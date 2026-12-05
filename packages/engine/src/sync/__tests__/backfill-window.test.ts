import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runInitialSync } from '../engine.js';
import type { SyncMappingWithCalendars } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig } from './helpers.js';

describe('initial sync window — window_days drives timeMax', () => {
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

  it('single listEvents call covers now to now+window_days when window_days is 90', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    const config = makeDefaultConfig({ window_days: 90 });
    const now = Date.now();
    vi.setSystemTime(now);

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      config,
      new Date(),
    );

    // Single call only — no backfill
    expect(mockProvider.listEvents).toHaveBeenCalledTimes(1);

    const callArgs = mockProvider.listEvents.mock.calls[0]?.[0] as Parameters<CalendarProvider['listEvents']>[0];
    const timeMin = new Date(callArgs.timeMin!).getTime();
    const timeMax = new Date(callArgs.timeMax!).getTime();

    expect(Math.abs(timeMin - now)).toBeLessThan(5000);

    const expected90 = now + 90 * 24 * 60 * 60 * 1000;
    expect(Math.abs(timeMax - expected90)).toBeLessThan(5000);
  });

  it('single listEvents call covers now to now+window_days when window_days is 30', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    const config = makeDefaultConfig({ window_days: 30 });
    const now = Date.now();
    vi.setSystemTime(now);

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      config,
      new Date(),
    );

    expect(mockProvider.listEvents).toHaveBeenCalledTimes(1);

    const callArgs = mockProvider.listEvents.mock.calls[0]?.[0] as Parameters<CalendarProvider['listEvents']>[0];
    const timeMax = new Date(callArgs.timeMax!).getTime();

    const expected30 = now + 30 * 24 * 60 * 60 * 1000;
    expect(Math.abs(timeMax - expected30)).toBeLessThan(5000);
  });

  it('timeMax uses config.sync.window_days, not a hardcoded value', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    // Use a non-standard window_days to verify the config value is actually used
    const config = makeDefaultConfig({ window_days: 60 });
    const now = Date.now();
    vi.setSystemTime(now);

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      config,
      new Date(),
    );

    expect(mockProvider.listEvents).toHaveBeenCalledTimes(1);

    const callArgs = mockProvider.listEvents.mock.calls[0]?.[0] as Parameters<CalendarProvider['listEvents']>[0];
    const timeMax = new Date(callArgs.timeMax!).getTime();

    const expected60 = now + 60 * 24 * 60 * 60 * 1000;
    const expected90 = now + 90 * 24 * 60 * 60 * 1000;

    // Should be ~60 days, NOT ~90 days
    expect(Math.abs(timeMax - expected60)).toBeLessThan(5000);
    expect(Math.abs(timeMax - expected90)).toBeGreaterThan(5000);
  });

  it('single listEvents call covers now to now+window_days when window_days is 14', async () => {
    mockProvider.listEvents.mockResolvedValue({
      events: [],
      nextSyncToken: 'token',
      nextPageToken: null,
    });

    const config = makeDefaultConfig({ window_days: 14 });
    const now = Date.now();
    vi.setSystemTime(now);

    await runInitialSync(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
      config,
      new Date(),
    );

    expect(mockProvider.listEvents).toHaveBeenCalledTimes(1);

    const callArgs = mockProvider.listEvents.mock.calls[0]?.[0] as Parameters<CalendarProvider['listEvents']>[0];
    const timeMax = new Date(callArgs.timeMax!).getTime();

    const expected14 = now + 14 * 24 * 60 * 60 * 1000;
    expect(Math.abs(timeMax - expected14)).toBeLessThan(5000);
  });
});
