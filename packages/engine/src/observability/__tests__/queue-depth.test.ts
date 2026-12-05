import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// vi.mock factories are hoisted to top of file — do NOT reference const variables
// declared in module scope (even above the call site); they won't be initialized yet.
// Use inline vi.fn() in factories and access mocks via vi.mocked() after import.

vi.mock('bullmq', () => ({
  Queue: vi.fn(() => ({
    getJobCounts: vi.fn(),
    on: vi.fn(),
  })),
}));

vi.mock('@calcloak/shared/redis', () => ({
  getBullmqConnection: vi.fn(() => ({})),
}));

vi.mock('../../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
}));

import * as Sentry from '@sentry/node';
import { Queue } from 'bullmq';

import logger from '../../lib/logger.js';
import { ALL_QUEUE_NAMES } from '../../sync/queue.js';
import { _resetQueueHandles, emitQueueDepths, startQueueDepthEmitter } from '../queue-depth.js';

const REDIS_URL = 'redis://localhost:6379';

function makeCountsResponse(overrides: Partial<Record<string, number>> = {}): Record<string, number> {
  return {
    waiting: 0,
    active: 0,
    delayed: 0,
    failed: 0,
    completed: 0,
    ...overrides,
  };
}

describe('emitQueueDepths', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _resetQueueHandles();
    // Re-configure mocked Queue constructor to return fresh fns with a default.
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse()),
      on: vi.fn(),
    }) as never);
  });

  afterEach(() => {
    vi.clearAllMocks();
    _resetQueueHandles();
  });

  it('logs a queue_depth info line for every queue in ALL_QUEUE_NAMES', async () => {
    await emitQueueDepths(REDIS_URL);

    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const depthCalls = infoCalls.filter(([, msg]) => msg === 'queue_depth');
    expect(depthCalls).toHaveLength(ALL_QUEUE_NAMES.length);
  });

  it('each queue_depth log includes the correct name and count fields', async () => {
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse({ waiting: 3, active: 1, delayed: 2, failed: 0, completed: 10 })),
      on: vi.fn(),
    }) as never);

    await emitQueueDepths(REDIS_URL);

    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const depthCalls = infoCalls.filter(([, msg]) => msg === 'queue_depth');

    for (const [fields] of depthCalls) {
      expect(fields).toMatchObject({
        waiting: 3,
        active: 1,
        delayed: 2,
        failed: 0,
        completed: 10,
      });
      expect(typeof fields['queue']).toBe('string');
    }

    const loggedNames = depthCalls.map(([fields]) => fields['queue']);
    for (const name of ALL_QUEUE_NAMES) {
      expect(loggedNames).toContain(name);
    }
  });

  it('emits queue_depth_threshold_breached warn when sync waiting exceeds threshold (100)', async () => {
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse({ waiting: 101 })),
      on: vi.fn(),
    }) as never);

    await emitQueueDepths(REDIS_URL);

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const breachWarns = warnCalls.filter(([, msg]) => msg === 'queue_depth_threshold_breached');
    const syncBreach = breachWarns.find(([fields]) => fields['queue'] === 'sync' && fields['waiting'] === 101);
    expect(syncBreach).toBeDefined();
  });

  it('does NOT emit threshold warning for sync queue when waiting is exactly 100 (not above)', async () => {
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse({ waiting: 100 })),
      on: vi.fn(),
    }) as never);

    await emitQueueDepths(REDIS_URL);

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const syncBreachWarns = warnCalls.filter(
      ([fields, msg]) => msg === 'queue_depth_threshold_breached' && fields['queue'] === 'sync',
    );
    expect(syncBreachWarns).toHaveLength(0);
  });

  it('emits queue_depth_threshold_breached warn when failed exceeds default threshold (5)', async () => {
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse({ failed: 6 })),
      on: vi.fn(),
    }) as never);

    await emitQueueDepths(REDIS_URL);

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const breachWarns = warnCalls.filter(([, msg]) => msg === 'queue_depth_threshold_breached');
    // Every queue returns failed=6, so every queue should breach
    expect(breachWarns.length).toBe(ALL_QUEUE_NAMES.length);
  });

  it('does NOT emit threshold warning when failed is exactly 5 (not above)', async () => {
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse({ failed: 5 })),
      on: vi.fn(),
    }) as never);

    await emitQueueDepths(REDIS_URL);

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const failedBreachWarns = warnCalls.filter(([, msg]) => msg === 'queue_depth_threshold_breached');
    expect(failedBreachWarns).toHaveLength(0);
  });

  it('calls Sentry.captureMessage when a threshold is breached', async () => {
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse({ failed: 6 })),
      on: vi.fn(),
    }) as never);

    await emitQueueDepths(REDIS_URL);

    expect(Sentry.captureMessage).toHaveBeenCalled();
    const calls = vi.mocked(Sentry.captureMessage).mock.calls as unknown as [string, string][];
    const warningCall = calls.find(([, level]) => level === 'warning');
    expect(warningCall).toBeDefined();
  });

  // Regression guard: without an 'error' listener, a transient Redis
  // reconnect forwarded through a Queue's internal connection has no listener to catch it,
  // which crashes the process. Asserts the shared withErrorHandler wiring stays in place even
  // if a future refactor stops routing queue construction through it.
  it('registers an error listener on every queue handle', async () => {
    const onMocks: ReturnType<typeof vi.fn>[] = [];
    vi.mocked(Queue).mockImplementation(() => {
      const onFn = vi.fn();
      onMocks.push(onFn);
      return {
        getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse()),
        on: onFn,
      } as never;
    });

    await emitQueueDepths(REDIS_URL);

    expect(onMocks).toHaveLength(ALL_QUEUE_NAMES.length);
    for (const onFn of onMocks) {
      expect(onFn).toHaveBeenCalledWith('error', expect.any(Function));
    }
  });

  it('does NOT call close() on any Queue handle during a normal cycle', async () => {
    // Queue handles are cached and shared — close() must never be called per-cycle
    // because it calls quit() on the shared ioredis connection.
    const closeMocks: ReturnType<typeof vi.fn>[] = [];
    vi.mocked(Queue).mockImplementation(() => {
      const closeFn = vi.fn().mockResolvedValue(undefined);
      closeMocks.push(closeFn);
      return {
        getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse()),
        close: closeFn,
        on: vi.fn(),
      } as never;
    });

    await emitQueueDepths(REDIS_URL);

    for (const closeFn of closeMocks) {
      expect(closeFn).not.toHaveBeenCalled();
    }
  });

  it('reuses the same Queue instances across multiple emitQueueDepths calls', async () => {
    await emitQueueDepths(REDIS_URL);
    await emitQueueDepths(REDIS_URL);

    // Queue constructor should only be called once per queue name (on first call)
    expect(vi.mocked(Queue)).toHaveBeenCalledTimes(ALL_QUEUE_NAMES.length);
  });

  it('per-queue isolation: first queue failing does not skip remaining queues', async () => {
    let callCount = 0;
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockImplementation(() => {
        callCount++;
        if (callCount === 1) {
          return Promise.reject(new Error('Redis timeout'));
        }
        return Promise.resolve(makeCountsResponse());
      }),
      on: vi.fn(),
    }) as never);

    await emitQueueDepths(REDIS_URL);

    // First queue fails → warn logged; remaining ALL_QUEUE_NAMES.length - 1 queues emit info
    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const depthCalls = infoCalls.filter(([, msg]) => msg === 'queue_depth');
    expect(depthCalls).toHaveLength(ALL_QUEUE_NAMES.length - 1);

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const queueFailed = warnCalls.filter(([, msg]) => msg === 'queue_depth_queue_failed');
    expect(queueFailed).toHaveLength(1);
    const [failedFields] = queueFailed[0] as unknown as [Record<string, unknown>];
    expect(typeof failedFields['queue']).toBe('string');
  });
});

describe('startQueueDepthEmitter in-flight guard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    _resetQueueHandles();
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue(makeCountsResponse()),
      on: vi.fn(),
    }) as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    _resetQueueHandles();
  });

  it('skips a tick when a previous cycle is still in flight', () => {
    // Make getJobCounts never resolve so the first cycle stays in flight indefinitely.
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockReturnValue(new Promise(() => { /* never resolves */ })),
      on: vi.fn(),
    }) as never);

    const interval = startQueueDepthEmitter(REDIS_URL);

    // Trigger first tick — starts a cycle that never finishes
    vi.advanceTimersByTime(60_000);
    // Trigger second tick — should be skipped because first is in flight
    vi.advanceTimersByTime(60_000);

    clearInterval(interval);

    // Queue constructor called only once (first cycle); second tick was skipped
    expect(vi.mocked(Queue)).toHaveBeenCalledTimes(ALL_QUEUE_NAMES.length);
  });
});

describe('ALL_QUEUE_NAMES registry', () => {
  it('contains no duplicate queue names', () => {
    const unique = new Set(ALL_QUEUE_NAMES);
    expect(unique.size).toBe(ALL_QUEUE_NAMES.length);
  });

  it('contains exactly the expected set of queue names', () => {
    const expected = new Set([
      'sync',
      'window-refresh',
      'subscribed-sync',
      'cleanup-sync-history',
      'cleanup-notifications',
      'cleanup-audit-events',
      'cleanup-sessions',
      'webhook-renew',
      'webhook-subscribe',
      'cleanup-mapping',
      'reset-mapping',
      'repoint-mapping',
      'cleanup-account',
      'webhook-reauthorize',
      'calendar-refresh',
      'needs-reauth-gauge',
    ]);
    expect(new Set(ALL_QUEUE_NAMES)).toEqual(expected);
  });
});
