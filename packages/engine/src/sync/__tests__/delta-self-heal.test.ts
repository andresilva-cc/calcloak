/**
 * Tests for delta-error self-heal.
 *
 * Covers:
 * - Engine (runDirectionalSync) delta-catch wrapping for 504/network/410/NotFound/CircuitBreaker/initial path
 * - Scheduler (runSyncCycle) counter increment / threshold-clear / reset / bidirectional-reverse / no-cross-increment
 * - window_refresh: DeltaSyncFailedError routes through handleDeltaSyncFailure
 *
 * Two test modules are used:
 *  - "engine" section imports runDirectionalSync directly (no engine.js mock)
 *  - "scheduler" section mocks engine.js so runSyncMapping/runInitialSync can be controlled
 */

// ============================================================================
// ENGINE TESTS — test runDirectionalSync directly (no engine.js mock needed)
// ============================================================================

import { describe, expect, it, vi } from 'vitest';
import { CircuitBreakerError } from '../errors.js';
import { DeltaSyncFailedError, NotFoundError, PermissionError, SyncTokenExpiredError } from '../../providers/errors.js';
import { classifyError } from '../errorCodes.js';
import { runDirectionalSync } from '../engine.js';
import type { SyncConfig } from '../engine.js';
import type { createRepository } from '../../db/repository.js';

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
  withScope: vi.fn(),
}));

const defaultSyncConfig: SyncConfig = {
  window_days: 90,
  max_events_per_cycle: 50,
  max_buffered_events: 10000,
  sync_free_events: false,
};

function makeCalendar(id: string, syncToken: string | null) {
  return {
    id,
    accountId: 'acct-1',
    externalId: `ext-${id}`,
    name: `Cal ${id}`,
    accessRole: null,
    isWritable: null,
    calendarKind: null,
    syncToken,
    lastSyncedAt: null,
    createdAt: new Date().toISOString(),
    deletedAt: null,
    pollPageToken: null,
    consecutiveListFailures: 0,
    consecutive403Failures: 0,
    consecutiveDeltaFailures: 0,
  };
}

function makeProviderThrowing(err: unknown) {
  return {
    listEvents: vi.fn().mockRejectedValue(err),
    createBusyBlock: vi.fn(),
    updateBusyBlock: vi.fn(),
    deleteBusyBlock: vi.fn(),
    listCalendars: vi.fn(),
    listManagedEvents: vi.fn().mockResolvedValue([]), // returns CalendarEvent[] directly
  };
}

function makeProviderOk() {
  return {
    listEvents: vi.fn().mockResolvedValue({ events: [], nextSyncToken: 'new-tok', nextPageToken: undefined }),
    createBusyBlock: vi.fn(),
    updateBusyBlock: vi.fn(),
    deleteBusyBlock: vi.fn(),
    listCalendars: vi.fn(),
    listManagedEvents: vi.fn().mockResolvedValue([]), // returns CalendarEvent[] directly
  };
}

function makeEngineRepo() {
  return {
    getEventLinkCountForMapping: vi.fn().mockResolvedValue(0),
    countEventLinksByMappingAndDirection: vi.fn().mockResolvedValue(0),
    getEventLinksBySourceIds: vi.fn().mockResolvedValue([]),
    getEventLinksByDestinationIds: vi.fn().mockResolvedValue([]),
    getEventLinksInWindow: vi.fn().mockResolvedValue([]),
    getEventLinkBySourceIdAndDirection: vi.fn().mockResolvedValue(undefined),
    getEventLinksByRecurringEventId: vi.fn().mockResolvedValue([]),
    getEventLinksByRecurringEventIdAndDirection: vi.fn().mockResolvedValue([]),
    getDestinationEventIdsByCalendarId: vi.fn().mockResolvedValue([]),
    consumeSafetyOverride: vi.fn().mockResolvedValue(false),
    updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
  } as unknown as ReturnType<typeof createRepository>;
}

const srcCal = makeCalendar('src-1', 'existing-delta-token');
const dstCal = makeCalendar('dst-1', null);
const mappingId = 'mapping-1';
const cycleStart = new Date();
const zeroResult = { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 };

describe('runDirectionalSync — delta catch wrapping', () => {
  it('(1) delta + 504 → throws DeltaSyncFailedError wrapping the original error', async () => {
    const cause = Object.assign(new Error('Upstream provider 504'), { status: 504 });
    const srcProvider = makeProviderThrowing(cause);

    await expect(
      runDirectionalSync(
        srcCal, dstCal, srcProvider as never, {} as never,
        'existing-delta-token', 'forward', mappingId,
        makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof DeltaSyncFailedError
      && err.calendarId === 'src-1'
      && err.direction === 'forward'
      && err.cause === cause,
    );
    expect(classifyError(cause)).toBe('provider_error');
  });

  it('(2) delta + ECONNRESET → throws DeltaSyncFailedError (provider_unreachable)', async () => {
    const cause = Object.assign(new Error('connect ECONNRESET'), { code: 'ECONNRESET' });
    const srcProvider = makeProviderThrowing(cause);

    await expect(
      runDirectionalSync(
        srcCal, dstCal, srcProvider as never, {} as never,
        'existing-delta-token', 'forward', mappingId,
        makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err instanceof DeltaSyncFailedError && err.cause === cause,
    );
    expect(classifyError(cause)).toBe('provider_unreachable');
  });

  it('(3) delta + 410 (SyncTokenExpiredError) → returns {newSyncToken:null}, NOT DeltaSyncFailedError', async () => {
    const srcProvider = makeProviderThrowing(new SyncTokenExpiredError('src-1'));

    const outcome = await runDirectionalSync(
      srcCal, dstCal, srcProvider as never, {} as never,
      'existing-delta-token', 'forward', mappingId,
      makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
    );
    expect(outcome.safetyTripped).toBe(false);
    // TypeScript discriminated union: safetyTripped===false guarantees newSyncToken exists
    if (!outcome.safetyTripped) {
      expect(outcome.newSyncToken).toBeNull();
    }
  });

  it('(4) delta + NotFoundError → re-thrown unwrapped', async () => {
    const srcProvider = makeProviderThrowing(new NotFoundError('src-1'));

    await expect(
      runDirectionalSync(
        srcCal, dstCal, srcProvider as never, {} as never,
        'existing-delta-token', 'forward', mappingId,
        makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
      ),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('(4b) delta + PermissionError → re-thrown unwrapped', async () => {
    const srcProvider = makeProviderThrowing(new PermissionError('src-1'));

    await expect(
      runDirectionalSync(
        srcCal, dstCal, srcProvider as never, {} as never,
        'existing-delta-token', 'forward', mappingId,
        makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
      ),
    ).rejects.toBeInstanceOf(PermissionError);
  });

  it('(5) delta + CircuitBreakerError → re-thrown unwrapped, not wrapped', async () => {
    const circuitErr = new CircuitBreakerError(mappingId, 10001);
    const srcProvider = makeProviderThrowing(circuitErr);

    await expect(
      runDirectionalSync(
        srcCal, dstCal, srcProvider as never, {} as never,
        'existing-delta-token', 'forward', mappingId,
        makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
      ),
    ).rejects.toBeInstanceOf(CircuitBreakerError);
  });

  it('(6a) delta + 429 (rate_limited) → propagates raw, NOT DeltaSyncFailedError', async () => {
    const cause = Object.assign(new Error('Too Many Requests'), { status: 429 });
    const srcProvider = makeProviderThrowing(cause);

    await expect(
      runDirectionalSync(
        srcCal, dstCal, srcProvider as never, {} as never,
        'existing-delta-token', 'forward', mappingId,
        makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err === cause && !(err instanceof DeltaSyncFailedError),
    );
    expect(classifyError(cause)).toBe('rate_limited');
  });

  it('(6) INITIAL path + 504 → propagates raw error, NOT DeltaSyncFailedError', async () => {
    const cause = Object.assign(new Error('Gateway timeout'), { status: 504 });
    const srcProvider = makeProviderThrowing(cause);
    const destProvider = makeProviderOk();
    const initialSrcCal = makeCalendar('src-init', null); // syncToken === null → initial path

    await expect(
      runDirectionalSync(
        initialSrcCal, dstCal, srcProvider as never, destProvider as never,
        null, // initial path
        'forward', mappingId,
        makeEngineRepo(), { ...zeroResult }, defaultSyncConfig, cycleStart,
      ),
    ).rejects.toSatisfy((err: unknown) =>
      err === cause && !(err instanceof DeltaSyncFailedError),
    );
  });
});

// Scheduler tests are in delta-self-heal-scheduler.test.ts (separate file required
// because vi.mock('../engine.js') would conflict with the direct runDirectionalSync import above).
