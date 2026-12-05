import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runDirectionalSync, runSyncMapping } from '../engine.js';
import { CircuitBreakerError } from '../errors.js';
import type { SyncMappingWithCalendars, SyncResult } from '../types.js';
import { createTestMapping, createTestSetup, makeDefaultConfig, makeEvent } from './helpers.js';

describe('circuit breaker — max_events_per_cycle', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;
  let mapping: SyncMappingWithCalendars;

  beforeEach(async () => {
    const setup = createTestSetup();
    repo = setup.repo;
    mockProvider = createMockCalendarProvider();
    mapping = await createTestMapping(repo);
  });

  it('throws CircuitBreakerError when created events reach max_events_per_cycle', async () => {
    const config = makeDefaultConfig({ max_events_per_cycle: 3 });

    // Return 3 events; creating the 3rd should trip the breaker (>= limit)
    const events = [
      makeEvent({ id: 'evt-1' }),
      makeEvent({ id: 'evt-2' }),
      makeEvent({ id: 'evt-3' }),
    ];

    mockProvider.listEvents.mockResolvedValue({
      events,
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-${String(callCount)}`;
    });

    await expect(
      runSyncMapping(mapping, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config),
    ).rejects.toThrow(CircuitBreakerError);
  });

  it('logs a structured error alert when circuit breaker fires', async () => {
    const config = makeDefaultConfig({ max_events_per_cycle: 2 });

    const events = [
      makeEvent({ id: 'evt-1' }),
      makeEvent({ id: 'evt-2' }),
    ];

    mockProvider.listEvents.mockResolvedValue({
      events,
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-${String(callCount)}`;
    });

    // Spy on logger.error to verify structured alert is emitted
    const loggerModule = await import('../../lib/logger.js');
    const errorSpy = vi.spyOn(loggerModule.default, 'error');

    try {
      await runSyncMapping(mapping, mockProvider as unknown as CalendarProvider, mockProvider as unknown as CalendarProvider, repo, config);
    }
    catch (err) {
      expect(err).toBeInstanceOf(CircuitBreakerError);
    }

    // Verify structured alert was logged with full context
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        mappingId: mapping.id,
        created: 2,
        max: 2,
      }),
      expect.stringContaining('Circuit breaker'),
    );
  });

  it('does not trip the circuit breaker when created count is below max_events_per_cycle', async () => {
    const config = makeDefaultConfig({ max_events_per_cycle: 5 });

    const events = [
      makeEvent({ id: 'evt-1' }),
      makeEvent({ id: 'evt-2' }),
    ];

    mockProvider.listEvents.mockResolvedValue({
      events,
      nextSyncToken: 'new-token',
      nextPageToken: null,
    });

    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-${String(callCount)}`;
    });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      config,
    );

    expect(result.created).toBe(2);
  });
});

// Reset / new mapping / expired token: the full-window scan must rebuild every block in one cycle.
describe('circuit breaker — initial full-window sync', () => {
  let repo: ReturnType<typeof createRepository>;
  let mockProvider: ReturnType<typeof createMockCalendarProvider>;

  const manyEvents = (n: number) =>
    Array.from({ length: n }, (_, i) => makeEvent({ id: `evt-${String(i)}` }));

  beforeEach(() => {
    repo = createTestSetup().repo;
    mockProvider = createMockCalendarProvider();
    let callCount = 0;
    mockProvider.createBusyBlock.mockImplementation(() => {
      callCount++;
      return `dst-${String(callCount)}`;
    });
  });

  it('creates all 120 blocks in one cycle when the source token is null (default cap 50)', async () => {
    const created = await createTestMapping(repo);
    // createTestMapping treats null as "use default", so clear the token the way Reset does.
    await repo.updateCalendarSyncToken(created.sourceCalendar.id, null);
    const mapping = { ...created, sourceCalendar: (await repo.getCalendarById(created.sourceCalendar.id))! };
    expect(mapping.sourceCalendar.syncToken).toBeNull();
    // Two pages so the limit has to grow with the events fetched so far.
    mockProvider.listEvents
      .mockResolvedValueOnce({ events: manyEvents(120).slice(0, 70), nextSyncToken: null, nextPageToken: 'page-2' })
      .mockResolvedValueOnce({ events: manyEvents(120).slice(70), nextSyncToken: 'fresh-token', nextPageToken: null });

    const result = await runSyncMapping(
      mapping,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      repo,
      makeDefaultConfig(),
    );

    expect(result.created).toBe(120);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(120);
    expect((await repo.getCalendarById(mapping.sourceCalendar.id))?.syncToken).toBe('fresh-token');
  });

  it('creates all 80 blocks on the reverse initial scan (reverse token null)', async () => {
    const mapping = await createTestMapping(repo);
    mockProvider.listEvents.mockResolvedValue({ events: manyEvents(80), nextSyncToken: 'rev-token', nextPageToken: null });
    const result: SyncResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

    const outcome = await runDirectionalSync(
      mapping.destinationCalendar,
      mapping.sourceCalendar,
      mockProvider as unknown as CalendarProvider,
      mockProvider as unknown as CalendarProvider,
      null,
      'reverse',
      mapping.id,
      repo,
      result,
      makeDefaultConfig(),
      new Date(),
    );

    expect(result.created).toBe(80);
    expect(outcome).toEqual({ safetyTripped: false, newSyncToken: 'rev-token' });
  });

  it('still trips at 50 on an incremental sync with 60 new events', async () => {
    const mapping = await createTestMapping(repo);
    mockProvider.listEvents.mockResolvedValue({ events: manyEvents(60), nextSyncToken: 'next-token', nextPageToken: null });

    await expect(
      runSyncMapping(
        mapping,
        mockProvider as unknown as CalendarProvider,
        mockProvider as unknown as CalendarProvider,
        repo,
        makeDefaultConfig(),
      ),
    ).rejects.toThrow(CircuitBreakerError);
    expect(mockProvider.createBusyBlock).toHaveBeenCalledTimes(50);
    expect((await repo.getCalendarById(mapping.sourceCalendar.id))?.syncToken).toBe('initial-sync-token');
  });
});
