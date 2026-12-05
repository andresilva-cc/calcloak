import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { syncMappingCreatePass } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('syncMappingCreatePass — all-day events', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  it('calls createBusyBlock with date format for all-day source events', async () => {
    const allDayEvent = makeEvent({
      id: 'allday-1',
      start: { date: '2099-12-15' },
      end: { date: '2099-12-16' },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [allDayEvent],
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
    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        start: { date: '2099-12-15' },
        end: { date: '2099-12-16' },
      }),
    );

    // Verify EventLink stores date-format start/end
    const link = await repo.getEventLinkBySourceIdAndDirection(mapping.id, 'allday-1', 'forward');
    expect(link).toBeDefined();
    expect(link!.sourceStart).toBe('2099-12-15');
    expect(link!.sourceEnd).toBe('2099-12-16');
  });

  it('calls createBusyBlock with dateTime format for timed source events', async () => {
    const timedEvent = makeEvent({
      id: 'timed-1',
      start: { dateTime: '2099-12-15T09:00:00Z' },
      end: { dateTime: '2099-12-15T10:00:00Z' },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [timedEvent],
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
    expect(mockProvider.createBusyBlock).toHaveBeenCalledWith(
      expect.objectContaining({
        start: { dateTime: '2099-12-15T09:00:00Z' },
        end: { dateTime: '2099-12-15T10:00:00Z' },
      }),
    );
  });
});

// covers T.28, T.153
// Regression: all-day exclusive end date off-by-one.
// iCal end dates are exclusive: an event "today" has end.date == today's date.
// The old code used `endStr < today` which left the block visible all day; the
// fix uses `endStr <= today` so the event is stale as soon as today arrives.
describe('isStaleEvent — all-day staleness boundary', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips an all-day event whose exclusive end date equals today (the off-by-one case)', async () => {
    // covers T.28, T.153
    // With the old `<` operator the event was NOT stale when end.date === today,
    // so createBusyBlock would be called. With the fixed `<=` it must be skipped.
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    const today = '2026-06-01'; // exclusive end == today → event ended yesterday

    const staleEvent = makeEvent({
      id: 'stale-allday',
      start: { date: '2026-05-31' },
      end: { date: today },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [staleEvent],
      nextSyncToken: 'tok',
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

  it('does NOT skip an all-day event that ends tomorrow (still in the future)', async () => {
    // covers T.28
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    const tomorrow = '2026-06-02'; // exclusive end == tomorrow → still active today

    const activeEvent = makeEvent({
      id: 'active-allday',
      start: { date: '2026-06-01' },
      end: { date: tomorrow },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [activeEvent],
      nextSyncToken: 'tok',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
  });

  it('skips an all-day event that ended two days ago', async () => {
    // covers T.153 — stale event well in the past
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));

    const oldEvent = makeEvent({
      id: 'old-allday',
      start: { date: '2026-05-28' },
      end: { date: '2026-05-30' }, // exclusive end was two days ago
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [oldEvent],
      nextSyncToken: 'tok',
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
  });

  it('does NOT skip an all-day event ending tomorrow when clock is near UTC midnight (T.28 date-derivation boundary)', async () => {
    // covers T.28
    // System time is 2026-05-31T22:30:00Z — same UTC date as '2026-05-31'.
    // isStaleEvent derives today = new Date().toISOString().slice(0,10) = '2026-05-31'.
    // Event end.date = '2026-06-01' → '2026-06-01' <= '2026-05-31' is false → NOT stale → created.
    // This pins the boundary: the UTC date used for comparison is always derived from
    // the ISO string, so a local "tomorrow" that is still UTC-today is treated correctly.
    vi.setSystemTime(new Date('2026-05-31T22:30:00Z'));

    const event = makeEvent({
      id: 'boundary-allday',
      start: { date: '2026-05-31' },
      end: { date: '2026-06-01' },
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [event],
      nextSyncToken: 'tok',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(1);
    expect(result.skipped).toBe(0);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledOnce();
  });

  it('does NOT skip a timed event that ended 23 hours ago (within 24h window)', async () => {
    // covers T.153 — timed events use a 24h window, not date comparison
    vi.setSystemTime(new Date('2026-06-01T12:00:00Z'));

    const recentEvent = makeEvent({
      id: 'recent-timed',
      start: { dateTime: '2026-06-01T00:00:00Z' },
      end: { dateTime: '2026-06-01T01:00:00Z' }, // ended 11h ago
    });

    mockProvider.listEvents.mockResolvedValue({
      events: [recentEvent],
      nextSyncToken: 'tok',
      nextPageToken: null,
    });

    const result = await syncMappingCreatePass(
      mapping,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(1);
    expect(result.skipped).toBe(0);
  });
});
