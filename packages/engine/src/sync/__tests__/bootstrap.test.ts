// rebuildUserSchedulers re-upserts per-user BullMQ schedulers on engine boot
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Use a mutable object to avoid TDZ issues with hoisted vi.mock factories.
// vi.mock is hoisted before const declarations, so bare const references in
// the factory body resolve to undefined. An object property reference is safe
// because the object itself is initialized before any test code runs.
const queueMocks = {
  scheduleUserSync: vi.fn().mockResolvedValue(undefined),
  scheduleUserWindowRefresh: vi.fn().mockResolvedValue(undefined),
  enqueueWindowRefreshOnce: vi.fn().mockResolvedValue(undefined),
  syncPollIntervalMs: 15 * 60 * 1000,
};

vi.mock('../queue.js', () => ({
  get SYNC_POLL_INTERVAL_MS() {
    return queueMocks.syncPollIntervalMs;
  },
  get scheduleUserSync() {
    return queueMocks.scheduleUserSync;
  },
  get scheduleUserWindowRefresh() {
    return queueMocks.scheduleUserWindowRefresh;
  },
  get enqueueWindowRefreshOnce() {
    return queueMocks.enqueueWindowRefreshOnce;
  },
  windowRefreshStaggerMs: (userId: string, now?: Date) => {
    void now;
    return (userId.charCodeAt(0) % 4) * 60 * 60 * 1000;
  },
}));

// Fixed reference instant used to compute STALE/FRESH offsets deterministically.
// 100h before the anchor is unmistakably stale; 1h before is unmistakably fresh —
// both are far enough from the 36h threshold that no load-time delay can flip them.
const ANCHOR_ISO = '2024-06-01T12:00:00.000Z';
const ANCHOR_MS = new Date(ANCHOR_ISO).getTime();
/** 100h before anchor — unmistakably older than the 36h threshold */
const STALE_ISO = new Date(ANCHOR_MS - 100 * 60 * 60 * 1000).toISOString();
/** 1h before anchor — unmistakably within the 36h threshold */
const FRESH_ISO = new Date(ANCHOR_MS - 1 * 60 * 60 * 1000).toISOString();

describe('rebuildUserSchedulers', () => {
  const fakeSyncQueue = {} as never;
  const fakeWindowRefreshQueue = {} as never;

  beforeEach(() => {
    vi.clearAllMocks();
    queueMocks.syncPollIntervalMs = 15 * 60 * 1000;
    // Re-apply default implementations in case a previous test set a reject/persistent mock.
    queueMocks.scheduleUserSync.mockResolvedValue(undefined);
    queueMocks.scheduleUserWindowRefresh.mockResolvedValue(undefined);
    queueMocks.enqueueWindowRefreshOnce.mockResolvedValue(undefined);
    // Pin Date.now() to ANCHOR_MS so the 36h threshold comparison in rebuildUserSchedulers
    // is evaluated against the same fixed instant we used to derive STALE_ISO/FRESH_ISO.
    vi.useFakeTimers();
    vi.setSystemTime(ANCHOR_MS);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('schedules sync and window-refresh for each user and returns the count', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');
    const { windowRefreshStaggerMs, SYNC_POLL_INTERVAL_MS } = await import('../queue.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([
        { userId: 'user-a', lastWindowRefreshAt: FRESH_ISO },
        { userId: 'user-b', lastWindowRefreshAt: FRESH_ISO },
      ]),
    } as never;

    const result = await rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue);

    expect(result).toBe(2);

    expect(queueMocks.scheduleUserSync).toHaveBeenCalledTimes(2);
    expect(queueMocks.scheduleUserSync).toHaveBeenCalledWith(fakeSyncQueue, 'user-a', SYNC_POLL_INTERVAL_MS);
    expect(queueMocks.scheduleUserSync).toHaveBeenCalledWith(fakeSyncQueue, 'user-b', SYNC_POLL_INTERVAL_MS);

    expect(queueMocks.scheduleUserWindowRefresh).toHaveBeenCalledTimes(2);
    expect(queueMocks.scheduleUserWindowRefresh).toHaveBeenCalledWith(
      fakeWindowRefreshQueue,
      'user-a',
      windowRefreshStaggerMs('user-a'),
    );
    expect(queueMocks.scheduleUserWindowRefresh).toHaveBeenCalledWith(
      fakeWindowRefreshQueue,
      'user-b',
      windowRefreshStaggerMs('user-b'),
    );
  });

  it('returns 0 and makes no schedule calls when there are no active users', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([]),
    } as never;

    const result = await rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue);

    expect(result).toBe(0);
    expect(queueMocks.scheduleUserSync).not.toHaveBeenCalled();
    expect(queueMocks.scheduleUserWindowRefresh).not.toHaveBeenCalled();
  });

  it('is best-effort: skips a failing user and continues, returns count of successes', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');
    const { windowRefreshStaggerMs, SYNC_POLL_INTERVAL_MS } = await import('../queue.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([
        { userId: 'user-a', lastWindowRefreshAt: FRESH_ISO },
        { userId: 'user-b', lastWindowRefreshAt: FRESH_ISO },
      ]),
    } as never;

    queueMocks.scheduleUserSync
      .mockRejectedValueOnce(new Error('Redis timeout'))
      .mockResolvedValueOnce(undefined);

    const result = await rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue);

    expect(result).toBe(1);
    // user-a failed at scheduleUserSync — scheduleUserWindowRefresh not called for it
    expect(queueMocks.scheduleUserSync).toHaveBeenCalledWith(fakeSyncQueue, 'user-b', SYNC_POLL_INTERVAL_MS);
    // window-refresh called only for user-b, with correct stagger
    expect(queueMocks.scheduleUserWindowRefresh).toHaveBeenCalledTimes(1);
    expect(queueMocks.scheduleUserWindowRefresh).toHaveBeenCalledWith(
      fakeWindowRefreshQueue,
      'user-b',
      windowRefreshStaggerMs('user-b'),
    );
  });

  it('does not throw even when all users fail', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([
        { userId: 'user-a', lastWindowRefreshAt: FRESH_ISO },
        { userId: 'user-b', lastWindowRefreshAt: FRESH_ISO },
      ]),
    } as never;

    queueMocks.scheduleUserSync.mockRejectedValue(new Error('Redis down'));

    await expect(
      rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue),
    ).resolves.toBe(0);
  });

  it('enqueues catch-up job for stale user (lastWindowRefreshAt older than 36h)', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([
        { userId: 'user-stale', lastWindowRefreshAt: STALE_ISO },
      ]),
    } as never;

    await rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue);

    expect(queueMocks.enqueueWindowRefreshOnce).toHaveBeenCalledOnce();
    expect(queueMocks.enqueueWindowRefreshOnce).toHaveBeenCalledWith(fakeWindowRefreshQueue, 'user-stale');
  });

  it('enqueues catch-up job for user with null lastWindowRefreshAt', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([
        { userId: 'user-never', lastWindowRefreshAt: null },
      ]),
    } as never;

    await rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue);

    expect(queueMocks.enqueueWindowRefreshOnce).toHaveBeenCalledOnce();
    expect(queueMocks.enqueueWindowRefreshOnce).toHaveBeenCalledWith(fakeWindowRefreshQueue, 'user-never');
  });

  it('does NOT enqueue catch-up job for fresh user (lastWindowRefreshAt within 36h)', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([
        { userId: 'user-fresh', lastWindowRefreshAt: FRESH_ISO },
      ]),
    } as never;

    await rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue);

    expect(queueMocks.enqueueWindowRefreshOnce).not.toHaveBeenCalled();
  });

  it('still counts user as rebuilt even when catch-up enqueue fails', async () => {
    const { rebuildUserSchedulers } = await import('../bootstrap.js');

    const repo = {
      getUsersWithActiveMappingsAndLastRefresh: vi.fn().mockResolvedValue([
        { userId: 'user-stale', lastWindowRefreshAt: STALE_ISO },
      ]),
    } as never;

    queueMocks.enqueueWindowRefreshOnce.mockRejectedValueOnce(new Error('Redis down'));

    const result = await rebuildUserSchedulers(repo, fakeSyncQueue, fakeWindowRefreshQueue);

    // Catch-up failure is non-fatal — user is still counted as rebuilt
    expect(result).toBe(1);
  });
});
