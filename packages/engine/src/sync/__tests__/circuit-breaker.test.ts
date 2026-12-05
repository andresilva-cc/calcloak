import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import type { CalendarProvider } from '../../providers/types.js';
import { runSyncMapping } from '../engine.js';
import { CircuitBreakerError } from '../errors.js';
import type { SyncMappingWithCalendars } from '../types.js';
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
