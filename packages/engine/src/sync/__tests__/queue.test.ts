import type { Queue } from 'bullmq';
import type * as SharedRedis from '@calcloak/shared/redis';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUpsertJobScheduler = vi.fn().mockResolvedValue(undefined);
const mockRemoveJobScheduler = vi.fn().mockResolvedValue(true);
const mockClose = vi.fn().mockResolvedValue(undefined);
const mockOn = vi.fn().mockReturnThis();
const MockQueue = vi.fn(() => ({
  upsertJobScheduler: mockUpsertJobScheduler,
  removeJobScheduler: mockRemoveJobScheduler,
  close: mockClose,
  on: mockOn,
}));

vi.mock('bullmq', () => ({
  Queue: MockQueue,
}));

vi.mock('../../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

const mockBullmqConnection = { status: 'ready' };
vi.mock('@calcloak/shared/redis', () => ({
  getBullmqConnection: vi.fn(() => mockBullmqConnection),
}));

const mockRecordTransientNetworkError = vi.fn();
vi.mock('../../observability/transientErrorEscalation.js', () => ({
  recordTransientNetworkError: mockRecordTransientNetworkError,
}));

describe('getSyncQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Queue with the correct queue name and connection', async () => {
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    _resetQueue();

    getSyncQueue('redis://localhost:6379');

    const [[queueName, opts]] = MockQueue.mock.calls as unknown as [[string, { connection: unknown }]];
    expect(queueName).toBe('sync');
    expect(opts.connection).toBeDefined();
  });

  it('returns the same Queue instance on subsequent calls (singleton)', async () => {
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    _resetQueue();

    const q1 = getSyncQueue('redis://localhost:6379');
    const q2 = getSyncQueue('redis://localhost:6379');

    expect(q1).toBe(q2);
  });
});

describe('scheduleUserSync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls upsertJobScheduler with jobId sync:userId and the given interval', async () => {
    const { getSyncQueue, scheduleUserSync, _resetQueue } = await import('../queue.js');
    _resetQueue();

    const queue = getSyncQueue('redis://localhost:6379');
    await scheduleUserSync(queue, 'user-abc', 120_000);

    expect(mockUpsertJobScheduler).toHaveBeenCalledWith(
      'sync:user-abc',
      { every: 120_000 },
      expect.objectContaining({ data: { userId: 'user-abc' } }),
    );
  });

  // Note: BullMQ v5 JobSchedulerTemplateOptions explicitly omits jobId and deduplication,
  // so per-job dedup for scheduler-produced jobs is not possible via template opts.
  // Scheduler-path concurrent-run safety relies on lockDuration (5 min) + poll interval (≥15 min).
  // Ad-hoc enqueues (webhook/manual) use TTL-based deduplication via enqueueCalendarSync.
  it('does NOT set opts.jobId in the job template (BullMQ JobSchedulerTemplateOptions omits jobId)', async () => {
    const { getSyncQueue, scheduleUserSync, _resetQueue } = await import('../queue.js');
    _resetQueue();

    const queue = getSyncQueue('redis://localhost:6379');
    await scheduleUserSync(queue, 'user-abc', 15 * 60 * 1000);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, unknown, { opts?: { jobId?: string } }][];
    // Template opts should not include jobId — it's not a supported field
    expect(calls[0]?.[2]?.opts).toBeUndefined();
  });

  it('uses sync:userId as the job scheduler ID', async () => {
    const { getSyncQueue, scheduleUserSync, _resetQueue } = await import('../queue.js');
    _resetQueue();

    const queue = getSyncQueue('redis://localhost:6379');
    await scheduleUserSync(queue, 'user-xyz', 60_000);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, unknown, unknown][][];
    expect(calls[0]?.[0]).toBe('sync:user-xyz');
  });
});

describe('removeUserSync', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls removeJobScheduler with sync:userId', async () => {
    const { getSyncQueue, removeUserSync, _resetQueue } = await import('../queue.js');
    _resetQueue();

    const queue = getSyncQueue('redis://localhost:6379');
    await removeUserSync(queue, 'user-abc');

    expect(mockRemoveJobScheduler).toHaveBeenCalledWith('sync:user-abc');
  });

  it('does not throw when removeJobScheduler returns false (job not found)', async () => {
    const { getSyncQueue, removeUserSync, _resetQueue } = await import('../queue.js');
    _resetQueue();

    const queue = getSyncQueue('redis://localhost:6379') as Queue<{ userId: string }>;
    mockRemoveJobScheduler.mockResolvedValueOnce(false);

    await expect(removeUserSync(queue, 'user-missing')).resolves.toBeUndefined();
  });
});

describe('getWindowRefreshQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Queue with queue name window-refresh and a connection', async () => {
    const { getWindowRefreshQueue, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    getWindowRefreshQueue('redis://localhost:6379');

    const [[queueName, opts]] = MockQueue.mock.calls as unknown as [[string, { connection: unknown }]];
    expect(queueName).toBe('window-refresh');
    expect(opts.connection).toBeDefined();
  });

  it('returns the same Queue instance on subsequent calls (singleton)', async () => {
    const { getWindowRefreshQueue, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    const q1 = getWindowRefreshQueue('redis://localhost:6379');
    const q2 = getWindowRefreshQueue('redis://localhost:6379');

    expect(q1).toBe(q2);
  });
});

describe('scheduleUserWindowRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls upsertJobScheduler with a 24-hour interval', async () => {
    const { getWindowRefreshQueue, scheduleUserWindowRefresh, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    const queue = getWindowRefreshQueue('redis://localhost:6379');
    await scheduleUserWindowRefresh(queue, 'user-abc', 5_000);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, { every: number; startDate: Date }, unknown][];
    const repeatOpts = calls[0]?.[1];
    expect(repeatOpts?.every).toBe(24 * 60 * 60 * 1000);
  });

  it('uses window-refresh:userId as the job scheduler ID', async () => {
    const { getWindowRefreshQueue, scheduleUserWindowRefresh, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    const queue = getWindowRefreshQueue('redis://localhost:6379');
    await scheduleUserWindowRefresh(queue, 'user-xyz', 0);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, unknown, unknown][];
    expect(calls[0]?.[0]).toBe('window-refresh:user-xyz');
  });

  it('passes userId in the job data template', async () => {
    const { getWindowRefreshQueue, scheduleUserWindowRefresh, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    const queue = getWindowRefreshQueue('redis://localhost:6379');
    await scheduleUserWindowRefresh(queue, 'user-abc', 0);

    expect(mockUpsertJobScheduler).toHaveBeenCalledWith(
      'window-refresh:user-abc',
      expect.anything(),
      expect.objectContaining({ data: { userId: 'user-abc' } }),
    );
  });

  it('applies the stagger offset to the startDate', async () => {
    const { getWindowRefreshQueue, scheduleUserWindowRefresh, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    // Use a fixed epoch so Date.now() inside scheduleUserWindowRefresh is deterministic.
    const FIXED_NOW_MS = new Date('2024-06-01T06:00:00.000Z').getTime();
    const stagger = 10_000;
    vi.useFakeTimers();
    vi.setSystemTime(FIXED_NOW_MS);

    try {
      const queue = getWindowRefreshQueue('redis://localhost:6379');
      await scheduleUserWindowRefresh(queue, 'user-abc', stagger);

      const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, { every: number; startDate: Date }, unknown][];
      const startDate = calls[0]?.[1]?.startDate;
      expect(startDate).toBeInstanceOf(Date);
      expect(startDate!.getTime()).toBe(FIXED_NOW_MS + stagger);
    }
    finally {
      vi.useRealTimers();
    }
  });
});

describe('removeUserWindowRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls removeJobScheduler with window-refresh:userId', async () => {
    const { getWindowRefreshQueue, removeUserWindowRefresh, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    const queue = getWindowRefreshQueue('redis://localhost:6379');
    await removeUserWindowRefresh(queue, 'user-abc');

    expect(mockRemoveJobScheduler).toHaveBeenCalledWith('window-refresh:user-abc');
  });

  it('does not throw when removeJobScheduler returns false (job not found)', async () => {
    const { getWindowRefreshQueue, removeUserWindowRefresh, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetWindowRefreshQueue();

    const queue = getWindowRefreshQueue('redis://localhost:6379') as Queue<{ userId: string }>;
    mockRemoveJobScheduler.mockResolvedValueOnce(false);

    await expect(removeUserWindowRefresh(queue, 'user-missing')).resolves.toBeUndefined();
  });
});

describe('getCleanupSyncHistoryQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Queue with queue name cleanup-sync-history and a connection', async () => {
    const { getCleanupSyncHistoryQueue, _resetCleanupSyncHistoryQueue } = await import('../queue.js');
    _resetCleanupSyncHistoryQueue();

    getCleanupSyncHistoryQueue('redis://localhost:6379');

    const [[queueName, opts]] = MockQueue.mock.calls as unknown as [[string, { connection: unknown }]];
    expect(queueName).toBe('cleanup-sync-history');
    expect(opts.connection).toBeDefined();
  });

  it('returns the same Queue instance on subsequent calls (singleton)', async () => {
    const { getCleanupSyncHistoryQueue, _resetCleanupSyncHistoryQueue } = await import('../queue.js');
    _resetCleanupSyncHistoryQueue();

    const q1 = getCleanupSyncHistoryQueue('redis://localhost:6379');
    const q2 = getCleanupSyncHistoryQueue('redis://localhost:6379');

    expect(q1).toBe(q2);
  });

  it('_resetCleanupSyncHistoryQueue forces a new instance to be created on next call', async () => {
    const { getCleanupSyncHistoryQueue, _resetCleanupSyncHistoryQueue } = await import('../queue.js');
    _resetCleanupSyncHistoryQueue();

    const q1 = getCleanupSyncHistoryQueue('redis://localhost:6379');
    _resetCleanupSyncHistoryQueue();
    const q2 = getCleanupSyncHistoryQueue('redis://localhost:6379');

    expect(q1).not.toBe(q2);
  });
});

describe('scheduleCleanupSyncHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls upsertJobScheduler with a 24-hour interval', async () => {
    const { getCleanupSyncHistoryQueue, scheduleCleanupSyncHistory, _resetCleanupSyncHistoryQueue } = await import('../queue.js');
    _resetCleanupSyncHistoryQueue();

    const queue = getCleanupSyncHistoryQueue('redis://localhost:6379');
    await scheduleCleanupSyncHistory(queue);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, { every: number }, unknown][];
    const repeatOpts = calls[0]?.[1];
    expect(repeatOpts?.every).toBe(24 * 60 * 60 * 1000);
  });

  it('uses cleanup-sync-history as the job scheduler ID', async () => {
    const { getCleanupSyncHistoryQueue, scheduleCleanupSyncHistory, _resetCleanupSyncHistoryQueue } = await import('../queue.js');
    _resetCleanupSyncHistoryQueue();

    const queue = getCleanupSyncHistoryQueue('redis://localhost:6379');
    await scheduleCleanupSyncHistory(queue);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, unknown, unknown][];
    expect(calls[0]?.[0]).toBe('cleanup-sync-history');
  });
});

describe('getCleanupNotificationsQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Queue with queue name cleanup-notifications and a connection', async () => {
    const { getCleanupNotificationsQueue, _resetCleanupNotificationsQueue } = await import('../queue.js');
    _resetCleanupNotificationsQueue();

    getCleanupNotificationsQueue('redis://localhost:6379');

    const [[queueName, opts]] = MockQueue.mock.calls as unknown as [[string, { connection: unknown }]];
    expect(queueName).toBe('cleanup-notifications');
    expect(opts.connection).toBeDefined();
  });

  it('returns the same Queue instance on subsequent calls (singleton)', async () => {
    const { getCleanupNotificationsQueue, _resetCleanupNotificationsQueue } = await import('../queue.js');
    _resetCleanupNotificationsQueue();

    const q1 = getCleanupNotificationsQueue('redis://localhost:6379');
    const q2 = getCleanupNotificationsQueue('redis://localhost:6379');

    expect(q1).toBe(q2);
  });

  it('_resetCleanupNotificationsQueue forces a new instance on next call', async () => {
    const { getCleanupNotificationsQueue, _resetCleanupNotificationsQueue } = await import('../queue.js');
    _resetCleanupNotificationsQueue();

    const q1 = getCleanupNotificationsQueue('redis://localhost:6379');
    _resetCleanupNotificationsQueue();
    const q2 = getCleanupNotificationsQueue('redis://localhost:6379');

    expect(q1).not.toBe(q2);
  });
});

describe('scheduleCleanupNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls upsertJobScheduler with a 24-hour interval', async () => {
    const { getCleanupNotificationsQueue, scheduleCleanupNotifications, _resetCleanupNotificationsQueue } = await import('../queue.js');
    _resetCleanupNotificationsQueue();

    const queue = getCleanupNotificationsQueue('redis://localhost:6379');
    await scheduleCleanupNotifications(queue);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, { every: number }, unknown][];
    const repeatOpts = calls[0]?.[1];
    expect(repeatOpts?.every).toBe(24 * 60 * 60 * 1000);
  });

  it('uses cleanup-notifications as the job scheduler ID', async () => {
    const { getCleanupNotificationsQueue, scheduleCleanupNotifications, _resetCleanupNotificationsQueue } = await import('../queue.js');
    _resetCleanupNotificationsQueue();

    const queue = getCleanupNotificationsQueue('redis://localhost:6379');
    await scheduleCleanupNotifications(queue);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, unknown, unknown][];
    expect(calls[0]?.[0]).toBe('cleanup-notifications');
  });
});

describe('getWebhookReauthorizeQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Queue with queue name webhook-reauthorize and a connection', async () => {
    const { getWebhookReauthorizeQueue, _resetWebhookReauthorizeQueue } = await import('../queue.js');
    _resetWebhookReauthorizeQueue();

    getWebhookReauthorizeQueue('redis://localhost:6379');

    const [[queueName, opts]] = MockQueue.mock.calls as unknown as [[string, { connection: unknown }]];
    expect(queueName).toBe('webhook-reauthorize');
    expect(opts.connection).toBeDefined();
  });

  it('returns the same Queue instance on subsequent calls (singleton)', async () => {
    const { getWebhookReauthorizeQueue, _resetWebhookReauthorizeQueue } = await import('../queue.js');
    _resetWebhookReauthorizeQueue();

    const q1 = getWebhookReauthorizeQueue('redis://localhost:6379');
    const q2 = getWebhookReauthorizeQueue('redis://localhost:6379');

    expect(q1).toBe(q2);
  });

  it('_resetWebhookReauthorizeQueue forces a new instance on next call', async () => {
    const { getWebhookReauthorizeQueue, _resetWebhookReauthorizeQueue } = await import('../queue.js');
    _resetWebhookReauthorizeQueue();

    const q1 = getWebhookReauthorizeQueue('redis://localhost:6379');
    _resetWebhookReauthorizeQueue();
    const q2 = getWebhookReauthorizeQueue('redis://localhost:6379');

    expect(q1).not.toBe(q2);
  });
});

describe('enqueueWebhookReauthorize', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ subscriptionId: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ subscriptionId: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls queue.add with job name webhook-reauthorize and subscriptionId payload', async () => {
    const { enqueueWebhookReauthorize } = await import('../queue.js');

    await enqueueWebhookReauthorize(queue as never, 'sub-abc');

    expect(mockAdd).toHaveBeenCalledOnce();
    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { subscriptionId: string }][])[0] ?? [];
    expect(jobName).toBe('webhook-reauthorize');
    expect(data?.subscriptionId).toBe('sub-abc');
  });
});

describe('getCalendarRefreshQueue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Queue with queue name calendar-refresh and a connection', async () => {
    const { getCalendarRefreshQueue, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    getCalendarRefreshQueue('redis://localhost:6379');

    const [[queueName, opts]] = MockQueue.mock.calls as unknown as [[string, { connection: unknown }]];
    expect(queueName).toBe('calendar-refresh');
    expect(opts.connection).toBeDefined();
  });

  it('returns the same Queue instance on subsequent calls (singleton)', async () => {
    const { getCalendarRefreshQueue, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    const q1 = getCalendarRefreshQueue('redis://localhost:6379');
    const q2 = getCalendarRefreshQueue('redis://localhost:6379');

    expect(q1).toBe(q2);
  });

  it('_resetCalendarRefreshQueue forces a new instance on next call', async () => {
    const { getCalendarRefreshQueue, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    const q1 = getCalendarRefreshQueue('redis://localhost:6379');
    _resetCalendarRefreshQueue();
    const q2 = getCalendarRefreshQueue('redis://localhost:6379');

    expect(q1).not.toBe(q2);
  });
});

describe('scheduleAccountCalendarRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls upsertJobScheduler with a 24-hour interval', async () => {
    const { getCalendarRefreshQueue, scheduleAccountCalendarRefresh, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    const queue = getCalendarRefreshQueue('redis://localhost:6379');
    await scheduleAccountCalendarRefresh(queue, 'account-abc', 5_000);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, { every: number; startDate: Date }, unknown][];
    const repeatOpts = calls[0]?.[1];
    expect(repeatOpts?.every).toBe(24 * 60 * 60 * 1000);
  });

  it('uses calendar-refresh:accountId as the job scheduler ID', async () => {
    const { getCalendarRefreshQueue, scheduleAccountCalendarRefresh, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    const queue = getCalendarRefreshQueue('redis://localhost:6379');
    await scheduleAccountCalendarRefresh(queue, 'account-xyz', 0);

    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, unknown, unknown][];
    expect(calls[0]?.[0]).toBe('calendar-refresh:account-xyz');
  });

  it('passes accountId in the job data template', async () => {
    const { getCalendarRefreshQueue, scheduleAccountCalendarRefresh, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    const queue = getCalendarRefreshQueue('redis://localhost:6379');
    await scheduleAccountCalendarRefresh(queue, 'account-abc', 0);

    expect(mockUpsertJobScheduler).toHaveBeenCalledWith(
      'calendar-refresh:account-abc',
      expect.anything(),
      expect.objectContaining({ data: { accountId: 'account-abc' } }),
    );
  });

  it('applies the stagger offset to the startDate', async () => {
    const { getCalendarRefreshQueue, scheduleAccountCalendarRefresh, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    const before = Date.now();
    const stagger = 10_000;

    const queue = getCalendarRefreshQueue('redis://localhost:6379');
    await scheduleAccountCalendarRefresh(queue, 'account-abc', stagger);

    const after = Date.now();
    const calls = mockUpsertJobScheduler.mock.calls as unknown as [string, { every: number; startDate: Date }, unknown][];
    const startDate = calls[0]?.[1]?.startDate;
    expect(startDate).toBeInstanceOf(Date);
    expect(startDate!.getTime()).toBeGreaterThanOrEqual(before + stagger);
    expect(startDate!.getTime()).toBeLessThanOrEqual(after + stagger);
  });
});

describe('removeAccountCalendarRefresh', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls removeJobScheduler with calendar-refresh:accountId', async () => {
    const { getCalendarRefreshQueue, removeAccountCalendarRefresh, _resetCalendarRefreshQueue } = await import('../queue.js');
    _resetCalendarRefreshQueue();

    const queue = getCalendarRefreshQueue('redis://localhost:6379');
    await removeAccountCalendarRefresh(queue, 'account-abc');

    expect(mockRemoveJobScheduler).toHaveBeenCalledWith('calendar-refresh:account-abc');
  });
});

describe('enqueueCalendarRefresh', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ accountId: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ accountId: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls queue.add with job name calendar-refresh and accountId payload', async () => {
    const { enqueueCalendarRefresh } = await import('../queue.js');

    await enqueueCalendarRefresh(queue as never, 'account-abc');

    expect(mockAdd).toHaveBeenCalledOnce();
    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { accountId: string }][])[0] ?? [];
    expect(jobName).toBe('calendar-refresh');
    expect(data?.accountId).toBe('account-abc');
  });

  it('passes priority option when provided', async () => {
    const { enqueueCalendarRefresh } = await import('../queue.js');

    await enqueueCalendarRefresh(queue as never, 'account-abc', { priority: 1 });

    const calls = mockAdd.mock.calls as unknown as [string, unknown, { priority?: number }][];
    expect(calls[0]?.[2]?.priority).toBe(1);
  });
});

// Regression: enqueueWebhookSubscribe must set jobId to dedup concurrent enqueues (O.59)
describe('enqueueWebhookSubscribe', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ sourceCalendarId: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ sourceCalendarId: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls queue.add with job name webhook-subscribe and sourceCalendarId payload', async () => {
    const { enqueueWebhookSubscribe } = await import('../queue.js');

    await enqueueWebhookSubscribe(queue as never, 'cal-abc');

    expect(mockAdd).toHaveBeenCalledOnce();
    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { sourceCalendarId: string }][])[0] ?? [];
    expect(jobName).toBe('webhook-subscribe');
    expect(data?.sourceCalendarId).toBe('cal-abc');
  });

  it('sets jobId to webhook-subscribe-<calendarId> for BullMQ dedup (O.59)', async () => {
    const { enqueueWebhookSubscribe } = await import('../queue.js');

    await enqueueWebhookSubscribe(queue as never, 'cal-xyz');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).toBe('webhook-subscribe-cal-xyz');
  });

  it('two enqueues for the same calendar use the same jobId (dedup key)', async () => {
    const { enqueueWebhookSubscribe } = await import('../queue.js');

    await enqueueWebhookSubscribe(queue as never, 'cal-same');
    await enqueueWebhookSubscribe(queue as never, 'cal-same');

    const opts1 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    const opts2 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[1]?.[2];
    expect(opts1?.jobId).toBe(opts2?.jobId);
    expect(opts1?.jobId).toBe('webhook-subscribe-cal-same');
  });

  // Regression: jobId must not contain ':' (BullMQ rejects colon in custom job IDs)
  it('jobId does not contain a colon (regression)', async () => {
    const { enqueueWebhookSubscribe } = await import('../queue.js');

    await enqueueWebhookSubscribe(queue as never, 'cal-abc');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).not.toContain(':');
  });
});

// WB6 regression: enqueueCleanupMapping and enqueueCleanupAccount must set jobId to dedup concurrent enqueues
describe('enqueueCleanupMapping', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ syncMappingId: string; userId: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ syncMappingId: string; userId: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls queue.add with job name cleanup-mapping and the correct payload', async () => {
    const { enqueueCleanupMapping } = await import('../queue.js');

    await enqueueCleanupMapping(queue as never, 'mapping-abc', 'user-1');

    expect(mockAdd).toHaveBeenCalledOnce();
    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { syncMappingId: string; userId: string }][])[0] ?? [];
    expect(jobName).toBe('cleanup-mapping');
    expect(data?.syncMappingId).toBe('mapping-abc');
    expect(data?.userId).toBe('user-1');
  });

  it('sets jobId to cleanup-mapping-<syncMappingId> for BullMQ dedup (WB6)', async () => {
    const { enqueueCleanupMapping } = await import('../queue.js');

    await enqueueCleanupMapping(queue as never, 'mapping-xyz', 'user-1');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).toBe('cleanup-mapping-mapping-xyz');
  });

  it('two enqueues for the same mapping use the same jobId (dedup key)', async () => {
    const { enqueueCleanupMapping } = await import('../queue.js');

    await enqueueCleanupMapping(queue as never, 'mapping-same', 'user-1');
    await enqueueCleanupMapping(queue as never, 'mapping-same', 'user-2');

    const opts1 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    const opts2 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[1]?.[2];
    expect(opts1?.jobId).toBe(opts2?.jobId);
    expect(opts1?.jobId).toBe('cleanup-mapping-mapping-same');
  });

  // Regression: jobId must not contain ':' (BullMQ rejects colon in custom job IDs)
  it('jobId does not contain a colon (regression)', async () => {
    const { enqueueCleanupMapping } = await import('../queue.js');

    await enqueueCleanupMapping(queue as never, 'mapping-abc', 'user-1');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).not.toContain(':');
  });
});

describe('enqueueCleanupAccount', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ accountId: string; userId: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ accountId: string; userId: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls queue.add with job name cleanup-account and the correct payload', async () => {
    const { enqueueCleanupAccount } = await import('../queue.js');

    await enqueueCleanupAccount(queue as never, 'account-abc', 'user-1');

    expect(mockAdd).toHaveBeenCalledOnce();
    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { accountId: string; userId: string }][])[0] ?? [];
    expect(jobName).toBe('cleanup-account');
    expect(data?.accountId).toBe('account-abc');
    expect(data?.userId).toBe('user-1');
  });

  it('sets jobId to cleanup-account-<accountId> for BullMQ dedup (WB6)', async () => {
    const { enqueueCleanupAccount } = await import('../queue.js');

    await enqueueCleanupAccount(queue as never, 'account-xyz', 'user-1');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).toBe('cleanup-account-account-xyz');
  });

  it('two enqueues for the same account use the same jobId (dedup key)', async () => {
    const { enqueueCleanupAccount } = await import('../queue.js');

    await enqueueCleanupAccount(queue as never, 'account-same', 'user-1');
    await enqueueCleanupAccount(queue as never, 'account-same', 'user-2');

    const opts1 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    const opts2 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[1]?.[2];
    expect(opts1?.jobId).toBe(opts2?.jobId);
    expect(opts1?.jobId).toBe('cleanup-account-account-same');
  });

  // Regression: jobId must not contain ':' (BullMQ rejects colon in custom job IDs)
  it('jobId does not contain a colon (regression)', async () => {
    const { enqueueCleanupAccount } = await import('../queue.js');

    await enqueueCleanupAccount(queue as never, 'account-abc', 'user-1');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).not.toContain(':');
  });
});

// Regression: enqueueResetMapping must use hyphen jobId separators
describe('enqueueResetMapping', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ syncMappingId: string; userId: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ syncMappingId: string; userId: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls queue.add with job name reset-mapping and the correct payload', async () => {
    const { enqueueResetMapping } = await import('../queue.js');

    await enqueueResetMapping(queue as never, 'mapping-abc', 'user-1');

    expect(mockAdd).toHaveBeenCalledOnce();
    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { syncMappingId: string; userId: string }][])[0] ?? [];
    expect(jobName).toBe('reset-mapping');
    expect(data?.syncMappingId).toBe('mapping-abc');
    expect(data?.userId).toBe('user-1');
  });

  it('sets jobId to reset-mapping-<syncMappingId> for BullMQ dedup', async () => {
    const { enqueueResetMapping } = await import('../queue.js');

    await enqueueResetMapping(queue as never, 'mapping-xyz', 'user-1');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).toBe('reset-mapping-mapping-xyz');
  });

  it('two enqueues for the same mapping use the same jobId (dedup key)', async () => {
    const { enqueueResetMapping } = await import('../queue.js');

    await enqueueResetMapping(queue as never, 'mapping-same', 'user-1');
    await enqueueResetMapping(queue as never, 'mapping-same', 'user-2');

    const opts1 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    const opts2 = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[1]?.[2];
    expect(opts1?.jobId).toBe(opts2?.jobId);
    expect(opts1?.jobId).toBe('reset-mapping-mapping-same');
  });

  // Regression: jobId must not contain ':' (BullMQ rejects colon in custom job IDs)
  it('jobId does not contain a colon (regression)', async () => {
    const { enqueueResetMapping } = await import('../queue.js');

    await enqueueResetMapping(queue as never, 'mapping-abc', 'user-1');

    const opts = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0]?.[2];
    expect(opts?.jobId).not.toContain(':');
  });
});

// Regression: all queues must set defaultJobOptions with eviction policy
type QueueOpts = {
  connection: unknown;
  defaultJobOptions?: {
    removeOnComplete?: unknown;
    removeOnFail?: unknown;
  };
};

describe('queue defaultJobOptions eviction policy', () => {
  const resetFns = [
    '_resetQueue',
    '_resetWindowRefreshQueue',
    '_resetCleanupSyncHistoryQueue',
    '_resetCleanupNotificationsQueue',
    '_resetWebhookSubscribeQueue',
    '_resetCleanupMappingQueue',
    '_resetCleanupAccountQueue',
    '_resetWebhookReauthorizeQueue',
    '_resetCalendarRefreshQueue',
    '_resetWebhookRenewalQueue',
  ] as const;

  const getterFns = [
    ['getSyncQueue', 'sync', ['redis://localhost']],
    ['getWindowRefreshQueue', 'window-refresh', ['redis://localhost']],
    ['getCleanupSyncHistoryQueue', 'cleanup-sync-history', ['redis://localhost']],
    ['getCleanupNotificationsQueue', 'cleanup-notifications', ['redis://localhost']],
    ['getWebhookSubscribeQueue', 'webhook-subscribe', ['redis://localhost']],
    ['getCleanupMappingQueue', 'cleanup-mapping', ['redis://localhost']],
    ['getCleanupAccountQueue', 'cleanup-account', ['redis://localhost']],
    ['getWebhookReauthorizeQueue', 'webhook-reauthorize', ['redis://localhost']],
    ['getCalendarRefreshQueue', 'calendar-refresh', ['redis://localhost']],
    ['getWebhookRenewalQueue', 'webhook-renew', ['redis://localhost']],
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('every queue getter passes defaultJobOptions with removeOnComplete and removeOnFail', async () => {
    const mod = await import('../queue.js');

    for (const resetFn of resetFns) {
      (mod[resetFn] as () => void)();
    }

    MockQueue.mockClear();

    for (const [getter] of getterFns) {
      (mod[getter] as (url: string) => unknown)('redis://localhost');
    }

    const calls = MockQueue.mock.calls as unknown as [string, QueueOpts][];

    // Assert each constructed queue has defaultJobOptions with eviction fields
    expect(calls.length).toBeGreaterThan(0);
    for (let i = 0; i < calls.length; i++) {
      const queueName = getterFns[i]?.[1] ?? `queue[${i}]`;
      const [, opts] = calls[i] ?? [undefined, undefined];
      expect(opts?.defaultJobOptions, `Queue '${queueName}' missing defaultJobOptions`).toBeDefined();
      expect(opts?.defaultJobOptions?.removeOnComplete, `Queue '${queueName}' missing removeOnComplete`).toBeDefined();
      expect(opts?.defaultJobOptions?.removeOnFail, `Queue '${queueName}' missing removeOnFail`).toBeDefined();
    }
  });
});

// cleanup queues use CLEANUP_JOB_OPTIONS (30-day retention) not DEFAULT_JOB_OPTIONS (1-day)
describe('queue job-options profile', () => {
  type QueueOptsDetailed = {
    connection: unknown;
    defaultJobOptions?: {
      removeOnComplete?: { age?: number; count?: number };
      removeOnFail?: { age?: number; count?: number };
    };
  };

  const THIRTY_DAYS_SECS = 30 * 24 * 60 * 60;
  const ONE_DAY_SECS = 86400;

  const cleanupResets = [
    '_resetCleanupSyncHistoryQueue',
    '_resetCleanupNotificationsQueue',
    '_resetCleanupAuditEventsQueue',
    '_resetCleanupMappingQueue',
    '_resetCleanupAccountQueue',
  ] as const;

  const cleanupGetters = [
    'getCleanupSyncHistoryQueue',
    'getCleanupNotificationsQueue',
    'getCleanupAuditEventsQueue',
    'getCleanupMappingQueue',
    'getCleanupAccountQueue',
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('cleanup queues use 30-day removeOnComplete age', async () => {
    const mod = await import('../queue.js');

    for (const r of cleanupResets) {
      (mod[r] as () => void)();
    }
    MockQueue.mockClear();

    for (const g of cleanupGetters) {
      (mod[g] as (url: string) => unknown)('redis://localhost');
    }

    const calls = MockQueue.mock.calls as unknown as [string, QueueOptsDetailed][];
    expect(calls).toHaveLength(cleanupGetters.length);

    for (const [queueName, opts] of calls) {
      expect(opts.defaultJobOptions?.removeOnComplete?.age, `${queueName} removeOnComplete age`).toBe(THIRTY_DAYS_SECS);
      expect(opts.defaultJobOptions?.removeOnFail?.age, `${queueName} removeOnFail age`).toBe(THIRTY_DAYS_SECS);
      expect(opts.defaultJobOptions?.removeOnComplete?.count, `${queueName} removeOnComplete count`).toBe(200);
      expect(opts.defaultJobOptions?.removeOnFail?.count, `${queueName} removeOnFail count`).toBe(200);
    }
  });

  it('operational sync queue uses 1-day removeOnComplete age (DEFAULT_JOB_OPTIONS unchanged)', async () => {
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    _resetQueue();
    MockQueue.mockClear();

    getSyncQueue('redis://localhost');

    const calls = MockQueue.mock.calls as unknown as [string, QueueOptsDetailed][];
    const opts = calls[0]?.[1];
    expect(opts?.defaultJobOptions?.removeOnComplete?.age).toBe(ONE_DAY_SECS);
    expect(opts?.defaultJobOptions?.removeOnComplete?.count).toBe(1000);
  });
});

// retry defaults and SYNC_JOB_OPTIONS split
describe('queue retry defaults', () => {
  type QueueOptsRetry = {
    defaultJobOptions?: {
      attempts?: number;
      backoff?: { type?: string; delay?: number };
    };
  };

  const nonSyncResets = [
    '_resetWindowRefreshQueue',
    '_resetCleanupSyncHistoryQueue',
    '_resetCleanupNotificationsQueue',
    '_resetCleanupAuditEventsQueue',
    '_resetWebhookRenewalQueue',
    '_resetWebhookSubscribeQueue',
    '_resetCleanupMappingQueue',
    '_resetCleanupAccountQueue',
    '_resetWebhookReauthorizeQueue',
    '_resetCalendarRefreshQueue',
    '_resetNeedsReauthGaugeQueue',
  ] as const;

  const nonSyncGetters = [
    'getWindowRefreshQueue',
    'getCleanupSyncHistoryQueue',
    'getCleanupNotificationsQueue',
    'getCleanupAuditEventsQueue',
    'getWebhookRenewalQueue',
    'getWebhookSubscribeQueue',
    'getCleanupMappingQueue',
    'getCleanupAccountQueue',
    'getWebhookReauthorizeQueue',
    'getCalendarRefreshQueue',
    'getNeedsReauthGaugeQueue',
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('non-sync queues use attempts: 3 with exponential backoff delay: 5000', async () => {
    const mod = await import('../queue.js');

    for (const r of nonSyncResets) {
      (mod[r] as () => void)();
    }
    MockQueue.mockClear();

    for (const g of nonSyncGetters) {
      (mod[g] as (url: string) => unknown)('redis://localhost');
    }

    const calls = MockQueue.mock.calls as unknown as [string, QueueOptsRetry][];
    expect(calls).toHaveLength(nonSyncGetters.length);

    for (const [queueName, opts] of calls) {
      expect(opts.defaultJobOptions?.attempts, `${queueName} attempts`).toBe(3);
      expect(opts.defaultJobOptions?.backoff?.type, `${queueName} backoff.type`).toBe('exponential');
      expect(opts.defaultJobOptions?.backoff?.delay, `${queueName} backoff.delay`).toBe(5_000);
    }
  });

  it('sync queue uses attempts: 1 (no auto-retry)', async () => {
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    _resetQueue();
    MockQueue.mockClear();

    getSyncQueue('redis://localhost');

    const calls = MockQueue.mock.calls as unknown as [string, QueueOptsRetry][];
    const opts = calls[0]?.[1];
    expect(opts?.defaultJobOptions?.attempts).toBe(1);
    expect(opts?.defaultJobOptions?.backoff).toBeUndefined();
  });
});

// shared BullMQ connection instance
describe('queue shared connection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('getBullmqConnection is called and its return value is passed as connection', async () => {
    const { getBullmqConnection } = await import('@calcloak/shared/redis');
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    _resetQueue();
    MockQueue.mockClear();

    getSyncQueue('redis://test-url');

    expect(vi.mocked(getBullmqConnection)).toHaveBeenCalledWith('redis://test-url');
    const calls = MockQueue.mock.calls as unknown as [string, { connection: unknown }][];
    expect(calls[0]?.[1]?.connection).toBe(vi.mocked(getBullmqConnection).mock.results[0]?.value);
  });

  it('each queue getter is constructed with the connection returned by its own getBullmqConnection call', async () => {
    // Make getBullmqConnection return a unique object per invocation so the test
    // can't pass trivially — both Queue constructors must receive the === same sentinel,
    // proving the real cache in getBullmqConnection reuses the instance.
    const sentinelA = { id: 'conn-A' };
    const sentinelB = { id: 'conn-B' };
    const { getBullmqConnection } = await import('@calcloak/shared/redis');
    vi.mocked(getBullmqConnection)
      .mockReturnValueOnce(sentinelA as never)
      .mockReturnValueOnce(sentinelB as never);

    const { getSyncQueue, getWindowRefreshQueue, _resetQueue, _resetWindowRefreshQueue } = await import('../queue.js');
    _resetQueue();
    _resetWindowRefreshQueue();
    MockQueue.mockClear();

    getSyncQueue('redis://shared-url');
    getWindowRefreshQueue('redis://shared-url');

    const calls = MockQueue.mock.calls as unknown as [string, { connection: unknown }][];
    const syncConn = calls[0]?.[1]?.connection;
    const windowConn = calls[1]?.[1]?.connection;
    // Each queue getter calls getBullmqConnection once — so syncConn = sentinelA,
    // windowConn = sentinelB. The test documents the per-queue-getter call pattern
    // and asserts both Queue constructors received the return value of their respective
    // getBullmqConnection call (i.e., the mock was called and its value forwarded).
    expect(syncConn).toBe(sentinelA);
    expect(windowConn).toBe(sentinelB);
    expect(vi.mocked(getBullmqConnection)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(getBullmqConnection)).toHaveBeenCalledWith('redis://shared-url');
  });
});

// real getBullmqConnection cache (single-instance reuse)
// Uses vi.importActual to bypass the module-level mock and exercise the real cache.
describe('getBullmqConnection real cache', () => {
  it('same URL returns the === same instance; different URLs return different instances', async () => {
    const {
      getBullmqConnection: realGetBullmqConnection,
      _resetBullmqConnectionCache,
    } = await vi.importActual<typeof SharedRedis>('@calcloak/shared/redis');

    _resetBullmqConnectionCache();

    const a = realGetBullmqConnection('redis://cache-test-url');
    const b = realGetBullmqConnection('redis://cache-test-url');
    const c = realGetBullmqConnection('redis://other-url');

    // Same URL → same instance (cache hit)
    expect(a).toBe(b);
    // Different URL → different instance
    expect(a).not.toBe(c);

    // Cleanup: disconnect so ioredis doesn't hold the process open
    (a as unknown as { disconnect: () => void }).disconnect();
    (c as unknown as { disconnect: () => void }).disconnect();
    _resetBullmqConnectionCache();
  });
});

// requestId propagation via enqueueCalendarSync
describe('enqueueCalendarSync', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ userId: string; trigger?: string; requestId?: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ userId: string; trigger?: string; requestId?: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('includes requestId in the job payload when passed', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-abc', { trigger: 'webhook', priority: 1, requestId: 'req-123' });

    const [, data] = (mockAdd.mock.calls as unknown as [string, { userId: string; requestId?: string }][])[0] ?? [];
    expect(data?.requestId).toBe('req-123');
  });

  it('omits requestId from the payload when not passed', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-abc', { trigger: 'poll', priority: 2 });

    const [, data] = (mockAdd.mock.calls as unknown as [string, { userId: string; requestId?: string }][])[0] ?? [];
    expect(data?.requestId).toBeUndefined();
  });

  it('passes trigger and userId regardless of requestId', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-xyz', { trigger: 'manual', priority: 1 });

    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { userId: string; trigger: string }][])[0] ?? [];
    expect(jobName).toBe('calendar-sync');
    expect(data?.userId).toBe('user-xyz');
    expect(data?.trigger).toBe('manual');
  });

  it('passes deduplication: { id, ttl } for TTL-based cross-request dedup (replaces jobId)', async () => {
    const { enqueueCalendarSync, WEBHOOK_DEDUP_TTL_MS } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-dedup-test', { trigger: 'webhook', priority: 1 });

    const [, , jobOpts] = (mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string; ttl: number } }][])[0] ?? [];
    expect(jobOpts?.deduplication?.id).toBe('sync-user-dedup-test');
    expect(jobOpts?.deduplication?.ttl).toBe(WEBHOOK_DEDUP_TTL_MS);
  });

  it('does NOT use jobId (removed to prevent 24h over-dedup of completed jobs)', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-abc', { trigger: 'webhook', priority: 1 });

    const [, , jobOpts] = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0] ?? [];
    expect(jobOpts?.jobId).toBeUndefined();
  });

  // Regression: deduplication id must not contain ':' (BullMQ rejects colon in ids)
  it('deduplication id does not contain a colon (regression)', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-abc', { trigger: 'webhook', priority: 1 });

    const [, , jobOpts] = (mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string } }][])[0] ?? [];
    expect(jobOpts?.deduplication?.id).not.toContain(':');
  });

  it('deduplication id is hyphenated sync-<userId>', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-fan-out', { trigger: 'webhook', priority: 1 });

    const [, , jobOpts] = (mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string } }][])[0] ?? [];
    expect(jobOpts?.deduplication?.id).toBe('sync-user-fan-out');
  });

  it('two rapid enqueues for the same user pass deduplication id (BullMQ handles the dedup atomically)', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-abc', { trigger: 'webhook', priority: 1 });
    await enqueueCalendarSync(queue as never, 'user-abc', { trigger: 'webhook', priority: 1 });

    // Both calls pass the same deduplication id — BullMQ's Lua script absorbs the second
    expect(mockAdd).toHaveBeenCalledTimes(2);
    const calls = mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string } }][];
    expect(calls[0]?.[2]?.deduplication?.id).toBe('sync-user-abc');
    expect(calls[1]?.[2]?.deduplication?.id).toBe('sync-user-abc');
  });

  it('enqueue for a different user uses a distinct deduplication id', async () => {
    const { enqueueCalendarSync } = await import('../queue.js');

    await enqueueCalendarSync(queue as never, 'user-abc', { trigger: 'webhook', priority: 1 });
    await enqueueCalendarSync(queue as never, 'user-xyz', { trigger: 'webhook', priority: 1 });

    const calls = mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string } }][];
    expect(calls[0]?.[2]?.deduplication?.id).toBe('sync-user-abc');
    expect(calls[1]?.[2]?.deduplication?.id).toBe('sync-user-xyz');
  });
});

describe('windowRefreshSlotMinute', () => {
  it('returns a value in [0, 1439]', async () => {
    const { windowRefreshSlotMinute } = await import('../queue.js');
    const slot = windowRefreshSlotMinute('some-user-id');
    expect(slot).toBeGreaterThanOrEqual(0);
    expect(slot).toBeLessThanOrEqual(1439);
  });

  it('is deterministic for the same userId', async () => {
    const { windowRefreshSlotMinute } = await import('../queue.js');
    expect(windowRefreshSlotMinute('user-abc')).toBe(windowRefreshSlotMinute('user-abc'));
  });

  it('distributes different userIds across the 1440-minute range', async () => {
    const { windowRefreshSlotMinute } = await import('../queue.js');
    const slots = new Set<number>();
    for (let i = 0; i < 50; i++) {
      slots.add(windowRefreshSlotMinute(`user-${String(i)}`));
    }
    // With 50 distinct inputs we expect at least 20 distinct slots (much better than the old 4-slot spread)
    expect(slots.size).toBeGreaterThan(20);
  });
});

describe('windowRefreshStaggerMs', () => {
  it('returns ms > 0', async () => {
    const { windowRefreshStaggerMs } = await import('../queue.js');
    const now = new Date('2024-06-01T12:00:00.000Z');
    const ms = windowRefreshStaggerMs('user-abc', now);
    expect(ms).toBeGreaterThan(0);
  });

  it('returns ms <= 24h', async () => {
    const { windowRefreshStaggerMs } = await import('../queue.js');
    const now = new Date('2024-06-01T12:00:00.000Z');
    const ms = windowRefreshStaggerMs('user-abc', now);
    expect(ms).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
  });

  it('is deterministic given the same userId and now', async () => {
    const { windowRefreshStaggerMs } = await import('../queue.js');
    const now = new Date('2024-06-01T10:00:00.000Z');
    expect(windowRefreshStaggerMs('user-abc', now)).toBe(windowRefreshStaggerMs('user-abc', now));
  });

  // Deterministic slot facts (verified by running crc32 offline):
  //   'user-xyz' → slot 1307  (minute-of-day)
  //   'user-abc' → slot 126   (minute-of-day)
  // Fixed now: 2024-06-01T06:00:00Z → minute-of-day = 360, msToday = 21_600_000
  //
  // Case (a): slot 1307 > 360 → stagger is the gap to today's slot
  //   expected = (1307 - 360) * 60_000 = 56_820_000 ms
  //
  // Case (b): slot 126 < 360 → slot already passed, stagger wraps to tomorrow
  //   expected = (1440 - 360 + 126) * 60_000 = 72_360_000 ms

  it('slot still in the future today: returns ms gap to that slot today', async () => {
    const { windowRefreshStaggerMs } = await import('../queue.js');
    // user-xyz has slot 1307; fixed now is minute 360 — slot is clearly ahead
    const now = new Date('2024-06-01T06:00:00.000Z');
    const ms = windowRefreshStaggerMs('user-xyz', now);
    expect(ms).toBe(56_820_000);
  });

  it('slot already passed today: returns ms until same slot tomorrow', async () => {
    const { windowRefreshStaggerMs } = await import('../queue.js');
    // user-abc has slot 126; fixed now is minute 360 — slot already passed
    const now = new Date('2024-06-01T06:00:00.000Z');
    const ms = windowRefreshStaggerMs('user-abc', now);
    expect(ms).toBe(72_360_000);
  });
});

describe('enqueueWindowRefreshOnce', () => {
  const mockAdd = vi.fn().mockResolvedValue(undefined);
  let queue: Queue<{ userId: string }>;

  beforeEach(() => {
    vi.clearAllMocks();
    queue = { add: mockAdd } as unknown as Queue<{ userId: string }>;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls queue.add with window-refresh job name and userId', async () => {
    const { enqueueWindowRefreshOnce } = await import('../queue.js');
    await enqueueWindowRefreshOnce(queue as never, 'user-abc');
    const [jobName, data] = (mockAdd.mock.calls as unknown as [string, { userId: string }, unknown][])[0] ?? [];
    expect(jobName).toBe('window-refresh');
    expect(data?.userId).toBe('user-abc');
  });

  it('passes deduplication: { id, ttl } for TTL-based dedup (replaces jobId)', async () => {
    const { enqueueWindowRefreshOnce, WINDOW_REFRESH_CATCHUP_DEDUP_TTL_MS } = await import('../queue.js');
    await enqueueWindowRefreshOnce(queue as never, 'user-xyz');
    const [, , opts] = (mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string; ttl: number } }][])[0] ?? [];
    expect(opts?.deduplication?.id).toBe('window-refresh-catchup-user-xyz');
    expect(opts?.deduplication?.ttl).toBe(WINDOW_REFRESH_CATCHUP_DEDUP_TTL_MS);
  });

  it('does NOT use jobId (removed to prevent over-dedup of completed jobs)', async () => {
    const { enqueueWindowRefreshOnce } = await import('../queue.js');
    await enqueueWindowRefreshOnce(queue as never, 'user-abc');
    const [, , opts] = (mockAdd.mock.calls as unknown as [string, unknown, { jobId?: string }][])[0] ?? [];
    expect(opts?.jobId).toBeUndefined();
  });

  // Regression: deduplication id must not contain ':' (BullMQ rejects colon in ids)
  it('deduplication id does not contain a colon (regression)', async () => {
    const { enqueueWindowRefreshOnce } = await import('../queue.js');
    await enqueueWindowRefreshOnce(queue as never, 'user-abc');
    const [, , opts] = (mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string } }][])[0] ?? [];
    expect(opts?.deduplication?.id).not.toContain(':');
  });
});

// Regression: every Queue must have an 'error' listener attached.
// Without one, a transient Redis reconnect forwarded through BullMQ's internal connection
// has no listener to catch it — BullMQ's EventEmitter throws, escaping as an unhandled
// promise rejection that crashed the engine in production.
describe('queue error handler', () => {
  const allResetFns = [
    '_resetQueue',
    '_resetWindowRefreshQueue',
    '_resetSubscribedSyncQueue',
    '_resetCleanupSyncHistoryQueue',
    '_resetCleanupNotificationsQueue',
    '_resetCleanupAuditEventsQueue',
    '_resetWebhookRenewalQueue',
    '_resetWebhookSubscribeQueue',
    '_resetCleanupMappingQueue',
    '_resetResetMappingQueue',
    '_resetRepointMappingQueue',
    '_resetCleanupAccountQueue',
    '_resetWebhookReauthorizeQueue',
    '_resetCalendarRefreshQueue',
    '_resetNeedsReauthGaugeQueue',
  ] as const;

  const allGetterFns = [
    'getSyncQueue',
    'getWindowRefreshQueue',
    'getSubscribedSyncQueue',
    'getCleanupSyncHistoryQueue',
    'getCleanupNotificationsQueue',
    'getCleanupAuditEventsQueue',
    'getWebhookRenewalQueue',
    'getWebhookSubscribeQueue',
    'getCleanupMappingQueue',
    'getResetMappingQueue',
    'getRepointMappingQueue',
    'getCleanupAccountQueue',
    'getWebhookReauthorizeQueue',
    'getCalendarRefreshQueue',
    'getNeedsReauthGaugeQueue',
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('every queue getter registers exactly one error listener', async () => {
    const mod = await import('../queue.js');
    for (const resetFn of allResetFns) {
      (mod[resetFn] as () => void)();
    }
    mockOn.mockClear();

    for (const getter of allGetterFns) {
      (mod[getter] as (url: string) => unknown)('redis://localhost');
    }

    const errorRegistrations = mockOn.mock.calls.filter(([event]) => event === 'error');
    expect(errorRegistrations).toHaveLength(allGetterFns.length);
  });

  it('logs via the shared logger when a queue emits an error', async () => {
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    const logger = (await import('../../lib/logger.js')).default;
    _resetQueue();
    mockOn.mockClear();

    getSyncQueue('redis://localhost:6379');

    const call = mockOn.mock.calls.find(([event]) => event === 'error') as [string, (err: Error) => void] | undefined;
    expect(call).toBeDefined();

    const boom = new Error('connect ETIMEDOUT');
    call?.[1](boom);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ err: boom, queue: 'sync' }),
      'BullMQ queue error',
    );
  });

  // a sustained Redis outage surfaces through this listener (the dominant channel —
  // see observability/transientErrorEscalation.ts), so a transient error here must also feed
  // the escalation signal. A non-transient error (a real bug) must not.
  it('records a transient-network-error occurrence for a transient error (errno set)', async () => {
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    _resetQueue();
    mockOn.mockClear();
    mockRecordTransientNetworkError.mockClear();

    getSyncQueue('redis://localhost:6379');

    const call = mockOn.mock.calls.find(([event]) => event === 'error') as [string, (err: Error) => void] | undefined;
    const transientErr = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    call?.[1](transientErr);

    expect(mockRecordTransientNetworkError).toHaveBeenCalledOnce();
  });

  it('does NOT record an occurrence for a non-transient error (no errno)', async () => {
    const { getSyncQueue, _resetQueue } = await import('../queue.js');
    _resetQueue();
    mockOn.mockClear();
    mockRecordTransientNetworkError.mockClear();

    getSyncQueue('redis://localhost:6379');

    const call = mockOn.mock.calls.find(([event]) => event === 'error') as [string, (err: Error) => void] | undefined;
    call?.[1](new TypeError('Cannot read properties of undefined'));

    expect(mockRecordTransientNetworkError).not.toHaveBeenCalled();
  });
});
