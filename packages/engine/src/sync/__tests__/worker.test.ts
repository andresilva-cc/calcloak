import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCaptureException = vi.fn();
const mockSetUser = vi.fn();
const mockWithScope = vi.fn((cb: (scope: { setUser: typeof mockSetUser }) => void) => {
  cb({ setUser: mockSetUser });
});

vi.mock('@sentry/node', () => ({
  captureException: mockCaptureException,
  withScope: mockWithScope,
}));

const mockWorkerOn = vi.fn();
const mockWorkerClose = vi.fn().mockResolvedValue(undefined);
const MockWorker = vi.fn(() => ({
  on: mockWorkerOn,
  close: mockWorkerClose,
}));

vi.mock('bullmq', () => ({
  Worker: MockWorker,
}));

vi.mock('../scheduler.js', () => ({
  runSyncCycle: vi.fn().mockResolvedValue(undefined),
  runWindowRefreshCycle: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../webhooks.js', () => ({
  runWebhookRenewal: vi.fn().mockResolvedValue(undefined),
  ensureSubscriptionsForSourceCalendars: vi.fn().mockResolvedValue(undefined),
  ensureSubscriptionForCalendar: vi.fn().mockResolvedValue(undefined),
  reauthorizeSubscriptionForId: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../cleanup.js', () => ({
  runCleanupForMapping: vi.fn().mockResolvedValue({ failedCount: 0 }),
  runCleanupForAccount: vi.fn().mockResolvedValue(undefined),
  finalizeUserDeletionIfComplete: vi.fn().mockResolvedValue(false),
}));

vi.mock('../calendarRefresh.js', () => ({
  runCalendarRefresh: vi.fn().mockResolvedValue(undefined),
}));

class MockNeedsReauthError extends Error {
  constructor(_email = 'user@example.com') {
    super('Account needs re-authentication');
    this.name = 'NeedsReauthError';
  }
}

vi.mock('../../auth/tokenManager.js', () => ({
  NeedsReauthError: MockNeedsReauthError,
}));

vi.mock('../../db/index.js', () => ({
  db: {},
}));

const mockChildLogger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
const mockEngineLogger = {
  child: vi.fn().mockReturnValue(mockChildLogger),
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
};

vi.mock('../../lib/logger.js', () => ({
  default: mockEngineLogger,
  logger: mockEngineLogger,
}));

const mockRedisInstance = { on: vi.fn() };
const mockBullmqRedisInstance = { on: vi.fn() };
vi.mock('@calcloak/shared/redis', () => ({
  getRedis: vi.fn(() => mockRedisInstance),
  getBullmqConnection: vi.fn(() => mockBullmqRedisInstance),
}));

const mockRecordTransientNetworkError = vi.fn();
vi.mock('../../observability/transientErrorEscalation.js', () => ({
  recordTransientNetworkError: mockRecordTransientNetworkError,
}));

const mockGetAllSyncMappings = vi.fn().mockResolvedValue([]);
const mockPruneSyncHistory = vi.fn().mockResolvedValue(undefined);
const mockPruneSyncHistoryOlderThan = vi.fn().mockResolvedValue(undefined);
const mockPruneNotifications = vi.fn().mockResolvedValue(undefined);
const mockPruneAuditEvents = vi.fn().mockResolvedValue(undefined);
const mockPruneExpiredSessions = vi.fn().mockResolvedValue(undefined);
const mockCountAccountsNeedingReauth = vi.fn().mockResolvedValue(0);
const mockGetAccountsNeedingReauth = vi.fn().mockResolvedValue([]);
const mockGetUserStatus = vi.fn().mockResolvedValue('active');
const mockHardDeleteAccount = vi.fn().mockResolvedValue(undefined);

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => ({
    getAllSyncMappings: mockGetAllSyncMappings,
    pruneSyncHistory: mockPruneSyncHistory,
    pruneSyncHistoryOlderThan: mockPruneSyncHistoryOlderThan,
    pruneNotifications: mockPruneNotifications,
    pruneAuditEvents: mockPruneAuditEvents,
    pruneExpiredSessions: mockPruneExpiredSessions,
    countAccountsNeedingReauth: mockCountAccountsNeedingReauth,
    getAccountsNeedingReauth: mockGetAccountsNeedingReauth,
    getUserStatus: mockGetUserStatus,
    hardDeleteAccount: mockHardDeleteAccount,
  })),
}));

const mockReconcileReauthNotifications = vi.fn().mockResolvedValue(undefined);
vi.mock('../notifications.js', () => ({
  reconcileReauthNotifications: mockReconcileReauthNotifications,
}));

type JobLike = { data: { userId: string; requestId?: string }; id?: string };
type ProcessorFn = (job: JobLike) => Promise<void>;
type FailedHandler = (job: JobLike | undefined, err: Error) => void;

function getCapturedProcessor(callIndex = 0): ProcessorFn {
  const calls = MockWorker.mock.calls as unknown as [string, ProcessorFn, unknown][];
  const processor = calls[callIndex]?.[1];
  if (!processor) throw new Error(`Worker constructor was not called (index ${callIndex})`);
  return processor;
}

function getCapturedFailedHandler(callIndex = 0): FailedHandler {
  const onCalls = mockWorkerOn.mock.calls as unknown as [string, FailedHandler][];
  const failedCalls = onCalls.filter(call => call[0] === 'failed');
  const handler = failedCalls[callIndex]?.[1];
  if (!handler) throw new Error(`No 'failed' event handler registered (index ${callIndex})`);
  return handler;
}

type ErrorHandler = (err: Error) => void;

function getCapturedErrorHandler(callIndex = 0): ErrorHandler {
  const onCalls = mockWorkerOn.mock.calls as unknown as [string, ErrorHandler][];
  const errorCalls = onCalls.filter(call => call[0] === 'error');
  const handler = errorCalls[callIndex]?.[1];
  if (!handler) throw new Error(`No 'error' event handler registered (index ${callIndex})`);
  return handler;
}

describe('createSyncWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the sync queue', async () => {
    const { createSyncWorker } = await import('../worker.js');

    createSyncWorker('redis://localhost:6379');

    const [[workerName, , workerOpts]] = MockWorker.mock.calls as unknown as [[string, unknown, { connection: unknown }]];
    expect(workerName).toBe('sync');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createSyncWorker } = await import('../worker.js');

    createSyncWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes lockDuration: 300000 (5 min) to prevent stall-triggered double-sync (WB4)', async () => {
    const { createSyncWorker } = await import('../worker.js');

    createSyncWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { lockDuration?: number }][];
    expect(calls[0]?.[2]?.lockDuration).toBe(300_000);
  });

  it('passes concurrency: 10 (default; per-user lock in runSyncCycle guards same-user serialisation)', async () => {
    const { createSyncWorker } = await import('../worker.js');
    createSyncWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(10);
  });

  it('uses the shared BullMQ connection instance (not { url })', async () => {
    const { getBullmqConnection } = await import('@calcloak/shared/redis');
    const { createSyncWorker } = await import('../worker.js');
    createSyncWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    expect(calls[0]?.[2]?.connection).toBe(vi.mocked(getBullmqConnection).mock.results[0]?.value);
  });
});

describe('sync worker failed handler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('captures the error in Sentry with user context on the failed event', async () => {
    const { createSyncWorker } = await import('../worker.js');

    createSyncWorker('redis://localhost:6379');

    const failedHandler = getCapturedFailedHandler();
    const err = new Error('sync failure');
    failedHandler({ data: { userId: 'user-sync-1' }, id: 'job-sync-1' }, err);

    expect(mockWithScope).toHaveBeenCalled();
    expect(mockSetUser).toHaveBeenCalledWith({ id: 'user-sync-1' });
    expect(mockCaptureException).toHaveBeenCalledWith(err);
  });
});

describe('sync worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls runSyncCycle with the userId from the job payload', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { createSyncWorker } = await import('../worker.js');

    createSyncWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await processor({ data: { userId: 'user-123' } });

    expect(vi.mocked(runSyncCycle)).toHaveBeenCalledWith('user-123', expect.anything(), 'poll', expect.anything());
  });

  // W3: redis-vs-null indistinguishable — assert the 4th arg is the real redis
  // client (mockRedisInstance) not null, proving the lock path is actually wired.
  it('passes the real Redis client (not null) to runSyncCycle as the 4th argument', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const { createSyncWorker } = await import('../worker.js');

    createSyncWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await processor({ data: { userId: 'user-redis-check' } });

    const calls = vi.mocked(runSyncCycle).mock.calls as unknown as [string, unknown, string, unknown][];
    expect(calls.length).toBeGreaterThan(0);
    const redisArg = calls[0]?.[3];
    // Must be the mockRedisInstance returned by getRedis(), not null or undefined.
    expect(redisArg).toBe(mockRedisInstance);
  });

  it('re-throws when runSyncCycle rejects so BullMQ marks the job as failed', async () => {
    const { runSyncCycle } = await import('../scheduler.js');
    const cause = new Error('DB connection failed');
    vi.mocked(runSyncCycle).mockRejectedValueOnce(cause);

    const { createSyncWorker } = await import('../worker.js');
    createSyncWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await expect(processor({ data: { userId: 'user-456' } })).rejects.toThrow('DB connection failed');
  });
});

// requestId propagation in sync worker
describe('sync worker requestId propagation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockEngineLogger.child.mockReturnValue(mockChildLogger);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls logger.child({ requestId }) when job has requestId', async () => {
    const { createSyncWorker } = await import('../worker.js');
    createSyncWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await processor({ data: { userId: 'user-rid', requestId: 'req-abc-123' } });

    expect(mockEngineLogger.child).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 'req-abc-123' }),
    );
  });

  it('does NOT call logger.child when job has no requestId', async () => {
    const { createSyncWorker } = await import('../worker.js');
    createSyncWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await processor({ data: { userId: 'user-no-rid' } });

    expect(mockEngineLogger.child).not.toHaveBeenCalled();
  });
});

describe('createWindowRefreshWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the window-refresh queue', async () => {
    const { createWindowRefreshWorker } = await import('../worker.js');

    createWindowRefreshWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('window-refresh');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createWindowRefreshWorker } = await import('../worker.js');

    createWindowRefreshWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 5 and lockDuration: 300000', async () => {
    const { createWindowRefreshWorker } = await import('../worker.js');
    createWindowRefreshWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(5);
    expect(calls[0]?.[2]?.lockDuration).toBe(300_000);
  });
});

describe('window-refresh worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls runWindowRefreshCycle with the userId from the job payload', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');
    const { createWindowRefreshWorker } = await import('../worker.js');

    createWindowRefreshWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await processor({ data: { userId: 'user-123' } });

    expect(vi.mocked(runWindowRefreshCycle)).toHaveBeenCalledWith('user-123', expect.anything(), expect.anything());
  });

  it('re-throws when runWindowRefreshCycle rejects so BullMQ marks the job as failed', async () => {
    const { runWindowRefreshCycle } = await import('../scheduler.js');
    const cause = new Error('Window refresh failed');
    vi.mocked(runWindowRefreshCycle).mockRejectedValueOnce(cause);

    const { createWindowRefreshWorker } = await import('../worker.js');
    createWindowRefreshWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await expect(processor({ data: { userId: 'user-456' } })).rejects.toThrow('Window refresh failed');
  });

  it('captures the error in Sentry with user context on the failed event', async () => {
    const { createWindowRefreshWorker } = await import('../worker.js');

    createWindowRefreshWorker('redis://localhost:6379');

    const failedHandler = getCapturedFailedHandler();
    const err = new Error('some failure');
    failedHandler({ data: { userId: 'user-789' }, id: 'job-1' }, err);

    expect(mockWithScope).toHaveBeenCalled();
    expect(mockSetUser).toHaveBeenCalledWith({ id: 'user-789' });
    expect(mockCaptureException).toHaveBeenCalledWith(err);
  });
});

describe('createCleanupSyncHistoryWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the cleanup-sync-history queue', async () => {
    const { createCleanupSyncHistoryWorker } = await import('../worker.js');

    createCleanupSyncHistoryWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('cleanup-sync-history');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createCleanupSyncHistoryWorker } = await import('../worker.js');

    createCleanupSyncHistoryWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 1 and lockDuration: 600000', async () => {
    const { createCleanupSyncHistoryWorker } = await import('../worker.js');
    createCleanupSyncHistoryWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(1);
    expect(calls[0]?.[2]?.lockDuration).toBe(600_000);
  });
});

describe('cleanup-sync-history worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls pruneSyncHistory for every sync mapping', async () => {
    mockGetAllSyncMappings.mockResolvedValue([
      { id: 'mapping-1' },
      { id: 'mapping-2' },
    ]);

    const { createCleanupSyncHistoryWorker } = await import('../worker.js');
    createCleanupSyncHistoryWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ id: 'job-cleanup-1' });

    expect(mockPruneSyncHistory).toHaveBeenCalledTimes(2);
    expect(mockPruneSyncHistory).toHaveBeenCalledWith('mapping-1', 200);
    expect(mockPruneSyncHistory).toHaveBeenCalledWith('mapping-2', 200);
  });

  // 14-day age-based prune runs before the 200-row cap prune
  it('calls pruneSyncHistoryOlderThan for every mapping with a ~14-day cutoff', async () => {
    mockGetAllSyncMappings.mockResolvedValue([{ id: 'mapping-1' }, { id: 'mapping-2' }]);

    const before = Date.now();

    const { createCleanupSyncHistoryWorker } = await import('../worker.js');
    createCleanupSyncHistoryWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ id: 'job-cleanup-age' });

    expect(mockPruneSyncHistoryOlderThan).toHaveBeenCalledTimes(2);
    const olderThanCalls = mockPruneSyncHistoryOlderThan.mock.calls as unknown as [string, Date][];
    const cutoff = olderThanCalls[0]?.[1];
    expect(cutoff).toBeInstanceOf(Date);
    // Cutoff should be approximately 14 days ago (within 5s tolerance)
    const expectedMs = 14 * 24 * 60 * 60 * 1000;
    expect(before - cutoff!.getTime()).toBeGreaterThan(expectedMs - 5_000);
    expect(before - cutoff!.getTime()).toBeLessThan(expectedMs + 5_000);
  });

  it('calls pruneSyncHistoryOlderThan BEFORE pruneSyncHistory (age first, then count cap)', async () => {
    mockGetAllSyncMappings.mockResolvedValue([{ id: 'mapping-ord' }]);
    const callOrder: string[] = [];
    mockPruneSyncHistoryOlderThan.mockImplementation(() => {
      callOrder.push('olderThan');
      return Promise.resolve();
    });
    mockPruneSyncHistory.mockImplementation(() => {
      callOrder.push('countCap');
      return Promise.resolve();
    });

    const { createCleanupSyncHistoryWorker } = await import('../worker.js');
    createCleanupSyncHistoryWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ id: 'job-cleanup-order' });

    expect(callOrder).toEqual(['olderThan', 'countCap']);
  });

  it('continues to next mapping if pruneSyncHistory throws for one mapping', async () => {
    mockGetAllSyncMappings.mockResolvedValue([
      { id: 'mapping-a' },
      { id: 'mapping-b' },
    ]);
    mockPruneSyncHistory
      .mockRejectedValueOnce(new Error('prune failed for mapping-a'))
      .mockResolvedValueOnce(undefined);

    const { createCleanupSyncHistoryWorker } = await import('../worker.js');
    createCleanupSyncHistoryWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-cleanup-2' })).resolves.toBeUndefined();
    expect(mockPruneSyncHistory).toHaveBeenCalledTimes(2);
  });
});

describe('createWebhookRenewalWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the webhook-renew queue', async () => {
    const { createWebhookRenewalWorker } = await import('../worker.js');

    createWebhookRenewalWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('webhook-renew');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createWebhookRenewalWorker } = await import('../worker.js');

    createWebhookRenewalWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes lockDuration: 600000 and concurrency: 10', async () => {
    const { createWebhookRenewalWorker } = await import('../worker.js');
    createWebhookRenewalWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.lockDuration).toBe(600_000);
    expect(calls[0]?.[2]?.concurrency).toBe(10);
  });
});

describe('webhook-renew worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls runWebhookRenewal when the processor is invoked', async () => {
    const { runWebhookRenewal } = await import('../webhooks.js');
    const { createWebhookRenewalWorker } = await import('../worker.js');

    createWebhookRenewalWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ id: 'job-webhook-renew-1' });

    expect(vi.mocked(runWebhookRenewal)).toHaveBeenCalledOnce();
  });

  it('re-throws when runWebhookRenewal rejects so BullMQ marks the job as failed', async () => {
    const { runWebhookRenewal } = await import('../webhooks.js');
    vi.mocked(runWebhookRenewal).mockRejectedValueOnce(new Error('renewal crashed'));

    const { createWebhookRenewalWorker } = await import('../worker.js');
    createWebhookRenewalWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-webhook-renew-2' })).rejects.toThrow('renewal crashed');
  });
});

describe('createCleanupNotificationsWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the cleanup-notifications queue', async () => {
    const { createCleanupNotificationsWorker } = await import('../worker.js');

    createCleanupNotificationsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('cleanup-notifications');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createCleanupNotificationsWorker } = await import('../worker.js');

    createCleanupNotificationsWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 1 and lockDuration: 120000', async () => {
    const { createCleanupNotificationsWorker } = await import('../worker.js');
    createCleanupNotificationsWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(1);
    expect(calls[0]?.[2]?.lockDuration).toBe(120_000);
  });
});

describe('cleanup-notifications worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls pruneNotifications with a threshold date approximately 90 days in the past', async () => {
    const { createCleanupNotificationsWorker } = await import('../worker.js');
    createCleanupNotificationsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    const before = Date.now();
    await processor({ id: 'job-notif-cleanup-1' });
    const after = Date.now();

    expect(mockPruneNotifications).toHaveBeenCalledOnce();
    const [thresholdDate] = (mockPruneNotifications.mock.calls as unknown as [Date][])[0] ?? [];
    expect(thresholdDate).toBeInstanceOf(Date);
    const ninetyDaysMs = 90 * 24 * 60 * 60 * 1000;
    expect(thresholdDate!.getTime()).toBeGreaterThanOrEqual(before - ninetyDaysMs - 1000);
    expect(thresholdDate!.getTime()).toBeLessThanOrEqual(after - ninetyDaysMs + 1000);
  });

  it('re-throws if pruneNotifications fails so BullMQ marks the job as failed', async () => {
    mockPruneNotifications.mockRejectedValueOnce(new Error('DB error'));

    const { createCleanupNotificationsWorker } = await import('../worker.js');
    createCleanupNotificationsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-notif-cleanup-2' })).rejects.toThrow('DB error');
  });
});

describe('createCleanupMappingWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the cleanup-mapping queue', async () => {
    const { createCleanupMappingWorker } = await import('../worker.js');

    createCleanupMappingWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('cleanup-mapping');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createCleanupMappingWorker } = await import('../worker.js');

    createCleanupMappingWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 1 and lockDuration: 600000', async () => {
    const { createCleanupMappingWorker } = await import('../worker.js');
    createCleanupMappingWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(1);
    expect(calls[0]?.[2]?.lockDuration).toBe(600_000);
  });
});

describe('cleanup-mapping worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls runCleanupForMapping with syncMappingId and userId from the job payload', async () => {
    const { runCleanupForMapping } = await import('../cleanup.js');
    const { createCleanupMappingWorker } = await import('../worker.js');

    createCleanupMappingWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { syncMappingId: string; userId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ data: { syncMappingId: 'mapping-1', userId: 'user-123' } });

    expect(vi.mocked(runCleanupForMapping)).toHaveBeenCalledWith('mapping-1', expect.anything(), 'user-123', false, expect.anything());
  });

  it('re-throws when runCleanupForMapping rejects so BullMQ marks the job as failed', async () => {
    const { runCleanupForMapping } = await import('../cleanup.js');
    vi.mocked(runCleanupForMapping).mockRejectedValueOnce(new Error('cleanup failed'));

    const { createCleanupMappingWorker } = await import('../worker.js');
    createCleanupMappingWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { syncMappingId: string; userId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ data: { syncMappingId: 'mapping-1', userId: 'user-123' } })).rejects.toThrow('cleanup failed');
  });

  it('captures the error in Sentry with user context on the failed event', async () => {
    const { createCleanupMappingWorker } = await import('../worker.js');

    createCleanupMappingWorker('redis://localhost:6379');

    const failedHandler = getCapturedFailedHandler();
    const err = new Error('mapping cleanup failure');
    failedHandler({ data: { userId: 'user-mapping-1' }, id: 'job-mapping-1' }, err);

    expect(mockWithScope).toHaveBeenCalled();
    expect(mockSetUser).toHaveBeenCalledWith({ id: 'user-mapping-1' });
    expect(mockCaptureException).toHaveBeenCalledWith(err);
  });
});

describe('createCleanupAccountWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the cleanup-account queue', async () => {
    const { createCleanupAccountWorker } = await import('../worker.js');

    createCleanupAccountWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('cleanup-account');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createCleanupAccountWorker } = await import('../worker.js');

    createCleanupAccountWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 1 and lockDuration: 600000', async () => {
    const { createCleanupAccountWorker } = await import('../worker.js');
    createCleanupAccountWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(1);
    expect(calls[0]?.[2]?.lockDuration).toBe(600_000);
  });
});

describe('cleanup-account worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls runCleanupForAccount with accountId and userId from the job payload', async () => {
    const { runCleanupForAccount } = await import('../cleanup.js');
    const { createCleanupAccountWorker } = await import('../worker.js');

    createCleanupAccountWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { accountId: string; userId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ data: { accountId: 'account-1', userId: 'user-123' } });

    expect(vi.mocked(runCleanupForAccount)).toHaveBeenCalledWith('account-1', 'user-123', expect.anything(), expect.anything());
  });

  it('re-throws when runCleanupForAccount rejects so BullMQ marks the job as failed', async () => {
    const { runCleanupForAccount } = await import('../cleanup.js');
    vi.mocked(runCleanupForAccount).mockRejectedValueOnce(new Error('account cleanup failed'));

    const { createCleanupAccountWorker } = await import('../worker.js');
    createCleanupAccountWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { accountId: string; userId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ data: { accountId: 'account-1', userId: 'user-123' }, attemptsMade: 0, opts: { attempts: 3 } } as never)).rejects.toThrow('account cleanup failed');
  });

  type AccountJob = { data: { accountId: string; userId: string }; id?: string; attemptsMade: number; opts: { attempts?: number } };
  function getAccountProcessor(): (job: AccountJob) => Promise<void> {
    const calls = MockWorker.mock.calls as unknown as [string, (job: AccountJob) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');
    return processor;
  }

  it('tries to finalize a pending user deletion after every successful account cleanup', async () => {
    const { finalizeUserDeletionIfComplete } = await import('../cleanup.js');
    const { createCleanupAccountWorker } = await import('../worker.js');
    createCleanupAccountWorker('redis://localhost:6379');

    await getAccountProcessor()({ data: { accountId: 'account-1', userId: 'user-123' }, attemptsMade: 0, opts: { attempts: 3 } });

    expect(vi.mocked(finalizeUserDeletionIfComplete)).toHaveBeenCalledWith('user-123', expect.anything());
  });

  it('re-throws on the final attempt when the user is NOT being deleted (plain disconnect)', async () => {
    const { runCleanupForAccount, finalizeUserDeletionIfComplete } = await import('../cleanup.js');
    vi.mocked(runCleanupForAccount).mockRejectedValueOnce(new Error('boom'));
    mockGetUserStatus.mockResolvedValueOnce('active');
    const { createCleanupAccountWorker } = await import('../worker.js');
    createCleanupAccountWorker('redis://localhost:6379');

    await expect(getAccountProcessor()({ data: { accountId: 'account-1', userId: 'user-123' }, attemptsMade: 2, opts: { attempts: 3 } })).rejects.toThrow('boom');

    expect(mockHardDeleteAccount).not.toHaveBeenCalled();
    expect(vi.mocked(finalizeUserDeletionIfComplete)).not.toHaveBeenCalled();
  });

  it('re-throws on a non-final attempt even during user deletion so BullMQ retries', async () => {
    const { runCleanupForAccount } = await import('../cleanup.js');
    vi.mocked(runCleanupForAccount).mockRejectedValueOnce(new Error('transient'));
    mockGetUserStatus.mockResolvedValueOnce('deleting');
    const { createCleanupAccountWorker } = await import('../worker.js');
    createCleanupAccountWorker('redis://localhost:6379');

    await expect(getAccountProcessor()({ data: { accountId: 'account-1', userId: 'user-123' }, attemptsMade: 0, opts: { attempts: 3 } })).rejects.toThrow('transient');

    expect(mockHardDeleteAccount).not.toHaveBeenCalled();
  });

  it('on the final attempt during user deletion, deletes the account data anyway and finalizes (never hangs)', async () => {
    const { runCleanupForAccount, finalizeUserDeletionIfComplete } = await import('../cleanup.js');
    vi.mocked(runCleanupForAccount).mockRejectedValueOnce(new Error('provider keeps failing'));
    mockGetUserStatus.mockResolvedValueOnce('deleting');
    const { createCleanupAccountWorker } = await import('../worker.js');
    createCleanupAccountWorker('redis://localhost:6379');

    await expect(getAccountProcessor()({ data: { accountId: 'account-1', userId: 'user-123' }, attemptsMade: 2, opts: { attempts: 3 } })).resolves.toBeUndefined();

    expect(mockHardDeleteAccount).toHaveBeenCalledWith('account-1');
    expect(vi.mocked(finalizeUserDeletionIfComplete)).toHaveBeenCalledWith('user-123', expect.anything());
  });

  it('captures the error in Sentry with user context on the failed event', async () => {
    const { createCleanupAccountWorker } = await import('../worker.js');

    createCleanupAccountWorker('redis://localhost:6379');

    const failedHandler = getCapturedFailedHandler();
    const err = new Error('account cleanup failure');
    failedHandler({ data: { userId: 'user-account-1' }, id: 'job-account-1' }, err);

    expect(mockWithScope).toHaveBeenCalled();
    expect(mockSetUser).toHaveBeenCalledWith({ id: 'user-account-1' });
    expect(mockCaptureException).toHaveBeenCalledWith(err);
  });
});

describe('createWebhookSubscribeWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the webhook-subscribe queue', async () => {
    const { createWebhookSubscribeWorker } = await import('../worker.js');

    createWebhookSubscribeWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('webhook-subscribe');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createWebhookSubscribeWorker } = await import('../worker.js');

    createWebhookSubscribeWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 10 and lockDuration: 120000', async () => {
    const { createWebhookSubscribeWorker } = await import('../worker.js');
    createWebhookSubscribeWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(10);
    expect(calls[0]?.[2]?.lockDuration).toBe(120_000);
  });
});

describe('webhook-subscribe worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls ensureSubscriptionForCalendar with the sourceCalendarId from the job payload', async () => {
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    const { createWebhookSubscribeWorker } = await import('../worker.js');

    createWebhookSubscribeWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { sourceCalendarId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ data: { sourceCalendarId: 'cal-123' }, id: 'job-webhook-subscribe-1' });

    expect(vi.mocked(ensureSubscriptionForCalendar)).toHaveBeenCalledOnce();
    const [calId] = (vi.mocked(ensureSubscriptionForCalendar).mock.calls as unknown as [string, unknown][])[0] ?? [];
    expect(calId).toBe('cal-123');
  });

  it('re-throws when ensureSubscriptionForCalendar rejects so BullMQ marks the job as failed', async () => {
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    vi.mocked(ensureSubscriptionForCalendar).mockRejectedValueOnce(new Error('subscribe crashed'));

    const { createWebhookSubscribeWorker } = await import('../worker.js');
    createWebhookSubscribeWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { sourceCalendarId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ data: { sourceCalendarId: 'cal-123' }, id: 'job-webhook-subscribe-2' })).rejects.toThrow('subscribe crashed');
  });
});

describe('createCalendarRefreshWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the calendar-refresh queue', async () => {
    const { createCalendarRefreshWorker } = await import('../worker.js');

    createCalendarRefreshWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('calendar-refresh');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createCalendarRefreshWorker } = await import('../worker.js');

    createCalendarRefreshWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 10 and lockDuration: 120000', async () => {
    const { createCalendarRefreshWorker } = await import('../worker.js');
    createCalendarRefreshWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(10);
    expect(calls[0]?.[2]?.lockDuration).toBe(120_000);
  });
});

describe('calendar-refresh worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls runCalendarRefresh with the accountId from the job payload', async () => {
    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    const { createCalendarRefreshWorker } = await import('../worker.js');

    createCalendarRefreshWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { accountId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ data: { accountId: 'account-123' } });

    expect(vi.mocked(runCalendarRefresh)).toHaveBeenCalledWith('account-123', expect.anything(), expect.anything());
  });

  it('re-throws when runCalendarRefresh rejects so BullMQ marks the job as failed', async () => {
    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    vi.mocked(runCalendarRefresh).mockRejectedValueOnce(new Error('calendar refresh failed'));

    const { createCalendarRefreshWorker } = await import('../worker.js');
    createCalendarRefreshWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { accountId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ data: { accountId: 'account-123' } })).rejects.toThrow('calendar refresh failed');
  });

  it('resolves (does not re-throw) when runCalendarRefresh throws NeedsReauthError (WB10)', async () => {
    // NeedsReauthError is terminal — the account is already marked needs_reauth.
    // The worker must complete the job normally so BullMQ does NOT retry it.
    const { runCalendarRefresh } = await import('../calendarRefresh.js');
    vi.mocked(runCalendarRefresh).mockRejectedValueOnce(new MockNeedsReauthError());

    const { createCalendarRefreshWorker } = await import('../worker.js');
    createCalendarRefreshWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { accountId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ data: { accountId: 'account-123' } })).resolves.toBeUndefined();
  });
});

describe('createWebhookReauthorizeWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the webhook-reauthorize queue', async () => {
    const { createWebhookReauthorizeWorker } = await import('../worker.js');

    createWebhookReauthorizeWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('webhook-reauthorize');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createWebhookReauthorizeWorker } = await import('../worker.js');

    createWebhookReauthorizeWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 10 and lockDuration: 120000', async () => {
    const { createWebhookReauthorizeWorker } = await import('../worker.js');
    createWebhookReauthorizeWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(10);
    expect(calls[0]?.[2]?.lockDuration).toBe(120_000);
  });
});

describe('webhook-reauthorize worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls reauthorizeSubscriptionForId with the subscriptionId from the job payload', async () => {
    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');
    const { createWebhookReauthorizeWorker } = await import('../worker.js');

    createWebhookReauthorizeWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { subscriptionId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ data: { subscriptionId: 'ms-sub-ext-abc' }, id: 'job-reauth-1' });

    expect(vi.mocked(reauthorizeSubscriptionForId)).toHaveBeenCalledOnce();
    const [subId] = (vi.mocked(reauthorizeSubscriptionForId).mock.calls as unknown as [string, unknown][])[0] ?? [];
    expect(subId).toBe('ms-sub-ext-abc');
  });

  it('re-throws when reauthorizeSubscriptionForId rejects so BullMQ marks the job as failed', async () => {
    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');
    vi.mocked(reauthorizeSubscriptionForId).mockRejectedValueOnce(new Error('reauth crashed'));

    const { createWebhookReauthorizeWorker } = await import('../worker.js');
    createWebhookReauthorizeWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { data: { subscriptionId: string }; id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ data: { subscriptionId: 'ms-sub-ext-abc' }, id: 'job-reauth-2' })).rejects.toThrow('reauth crashed');
  });
});

describe('createNeedsReauthGaugeWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the needs-reauth-gauge queue', async () => {
    const { createNeedsReauthGaugeWorker } = await import('../worker.js');

    createNeedsReauthGaugeWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('needs-reauth-gauge');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createNeedsReauthGaugeWorker } = await import('../worker.js');

    createNeedsReauthGaugeWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 1 and lockDuration: 120000', async () => {
    const { createNeedsReauthGaugeWorker } = await import('../worker.js');
    createNeedsReauthGaugeWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(1);
    expect(calls[0]?.[2]?.lockDuration).toBe(120_000);
  });

  it('also runs reconcileReauthNotifications alongside emitNeedsReauthGauge', async () => {
    const { createNeedsReauthGaugeWorker } = await import('../worker.js');
    createNeedsReauthGaugeWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await processor({ data: { userId: '' }, id: 'job-gauge-1' });

    expect(mockCountAccountsNeedingReauth).toHaveBeenCalledOnce();
    expect(mockReconcileReauthNotifications).toHaveBeenCalledOnce();
  });

  it('job fails if reconcileReauthNotifications rejects unexpectedly', async () => {
    mockReconcileReauthNotifications.mockRejectedValueOnce(new Error('sweep exploded'));

    const { createNeedsReauthGaugeWorker } = await import('../worker.js');
    createNeedsReauthGaugeWorker('redis://localhost:6379');

    const processor = getCapturedProcessor();
    await expect(processor({ data: { userId: '' }, id: 'job-gauge-2' })).rejects.toThrow('sweep exploded');
  });
});

describe('createCleanupAuditEventsWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a BullMQ Worker listening on the cleanup-audit-events queue', async () => {
    const { createCleanupAuditEventsWorker } = await import('../worker.js');

    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown }][];
    const [workerName, , workerOpts] = calls[0] ?? ['', undefined, { connection: undefined }];
    expect(workerName).toBe('cleanup-audit-events');
    expect(workerOpts.connection).toBeDefined();
  });

  it('registers error and failed event handlers', async () => {
    const { createCleanupAuditEventsWorker } = await import('../worker.js');

    createCleanupAuditEventsWorker('redis://localhost:6379');

    const onCalls = mockWorkerOn.mock.calls as unknown as [string, unknown][];
    const eventNames = onCalls.map(call => call[0]);
    expect(eventNames).toContain('error');
    expect(eventNames).toContain('failed');
  });

  it('passes concurrency: 1 and lockDuration: 600000', async () => {
    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');
    const calls = MockWorker.mock.calls as unknown as [string, unknown, { concurrency?: number; lockDuration?: number }][];
    expect(calls[0]?.[2]?.concurrency).toBe(1);
    expect(calls[0]?.[2]?.lockDuration).toBe(600_000);
  });
});

describe('cleanup-audit-events worker job processor', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls pruneAuditEvents with a threshold date exactly 1 year in the past', async () => {
    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    const before = new Date();
    before.setFullYear(before.getFullYear() - 1);
    // Allow ±2 seconds for test execution time
    const earliestMs = before.getTime() - 2000;
    const latestMs = before.getTime() + 2000;

    await processor({ id: 'job-audit-cleanup-1' });

    expect(mockPruneAuditEvents).toHaveBeenCalledOnce();
    const [thresholdDate] = (mockPruneAuditEvents.mock.calls as unknown as [Date][])[0] ?? [];
    expect(thresholdDate).toBeInstanceOf(Date);
    expect(thresholdDate!.getTime()).toBeGreaterThanOrEqual(earliestMs);
    expect(thresholdDate!.getTime()).toBeLessThanOrEqual(latestMs);
  });

  it('threshold is based on full year — not 30-day approximation', async () => {
    // Pin the clock to 2025-03-31 to verify year semantics:
    // setFullYear(-1) from 2025-03-31 → 2024-03-31, not 2024-03-26 (360 days).
    const fakeNow = new Date('2025-03-31T12:00:00Z');
    vi.setSystemTime(fakeNow);

    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ id: 'job-audit-cleanup-month' });

    const [thresholdDate] = (mockPruneAuditEvents.mock.calls as unknown as [Date][])[0] ?? [];
    expect(thresholdDate).toBeInstanceOf(Date);
    // 1 year back from 2025-03-31 is 2024-03-31
    expect(thresholdDate!.getUTCFullYear()).toBe(2024);
    expect(thresholdDate!.getUTCMonth()).toBe(2); // March = 2 (0-indexed)
    expect(thresholdDate!.getUTCDate()).toBe(31);

    vi.useRealTimers();
  });

  it('threshold does not overflow on Jan-31 (month-end safety)', async () => {
    // setMonth(month - 12) on Jan-31 would roll Feb-31 → Mar-3 (or Mar-2 in a leap year),
    // landing the cutoff ~a month late. setFullYear(-1) must stay on Jan-31.
    const fakeNow = new Date('2025-01-31T00:00:00Z');
    vi.setSystemTime(fakeNow);

    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await processor({ id: 'job-audit-cleanup-jan31' });

    const [thresholdDate] = (mockPruneAuditEvents.mock.calls as unknown as [Date][])[0] ?? [];
    expect(thresholdDate).toBeInstanceOf(Date);
    // Must be 2024-01-31, not 2024-03-03 (the setMonth overflow result)
    expect(thresholdDate!.getUTCFullYear()).toBe(2024);
    expect(thresholdDate!.getUTCMonth()).toBe(0); // January = 0
    expect(thresholdDate!.getUTCDate()).toBe(31);

    vi.useRealTimers();
  });

  it('re-throws if pruneAuditEvents fails so BullMQ marks the job as failed', async () => {
    mockPruneAuditEvents.mockRejectedValueOnce(new Error('DB error'));

    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-audit-cleanup-2' })).rejects.toThrow('DB error');
  });

  // deploy migration-window race
  it('resolves (does not re-throw) when pruneAuditEvents rejects with SQLSTATE 42P01 (table not yet migrated)', async () => {
    const undefinedTableError = Object.assign(new Error('relation "audit_events" does not exist'), { code: '42P01' });
    mockPruneAuditEvents.mockRejectedValueOnce(undefinedTableError);

    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-audit-cleanup-42p01' })).resolves.toBeUndefined();
  });

  // drizzle-orm >= 0.44 wraps driver errors in DrizzleQueryError, with the SQLSTATE on `.cause`
  it('resolves when the 42P01 error is wrapped by drizzle (code on .cause)', async () => {
    const undefinedTableError = Object.assign(new Error('relation "audit_events" does not exist'), { code: '42P01' });
    mockPruneAuditEvents.mockRejectedValueOnce(new Error('Failed query: delete from "audit_events"', { cause: undefinedTableError }));

    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-audit-cleanup-42p01-wrapped' })).resolves.toBeUndefined();
  });

  // deploy migration-window race
  it('re-throws when pruneAuditEvents rejects with a non-42P01 Postgres error code', async () => {
    const connectionError = Object.assign(new Error('connection failure'), { code: '08006' });
    mockPruneAuditEvents.mockRejectedValueOnce(connectionError);

    const { createCleanupAuditEventsWorker } = await import('../worker.js');
    createCleanupAuditEventsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][];
    const processor = calls[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-audit-cleanup-08006' })).rejects.toThrow('connection failure');
  });
});

// a sustained Redis outage surfaces through these listeners (the dominant channel — see
// observability/transientErrorEscalation.ts), so every worker's 'error' listener must feed the
// escalation signal for a transient error, and must NOT for a real bug. Looping over every
// factory (rather than just one) guards against a future worker being added without this —
// the same "missed one site" root cause as the original transient-error crash missing-listener bug.
describe('worker \'error\' listeners record transient network errors', () => {
  const factoryNames = [
    'createSyncWorker',
    'createWindowRefreshWorker',
    'createCleanupNotificationsWorker',
    'createCleanupAuditEventsWorker',
    'createWebhookRenewalWorker',
    'createWebhookSubscribeWorker',
    'createCleanupMappingWorker',
    'createResetMappingWorker',
    'createRepointMappingWorker',
    'createCleanupAccountWorker',
    'createWebhookReauthorizeWorker',
    'createCalendarRefreshWorker',
    'createNeedsReauthGaugeWorker',
    'createSubscribedSyncWorker',
    'createCleanupSyncHistoryWorker',
  ] as const;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each(factoryNames)('%s records a transient-network-error occurrence for a transient error, but not for a bug', async (factoryName) => {
    const mod = await import('../worker.js');
    (mod[factoryName] as (url: string) => unknown)('redis://localhost:6379');

    const errorHandler = getCapturedErrorHandler();

    const transientErr = Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' });
    errorHandler(transientErr);
    expect(mockRecordTransientNetworkError).toHaveBeenCalledOnce();

    mockRecordTransientNetworkError.mockClear();
    errorHandler(new TypeError('Cannot read properties of undefined'));
    expect(mockRecordTransientNetworkError).not.toHaveBeenCalled();
  });
});

describe('createCleanupSessionsWorker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('listens on the cleanup-sessions queue and registers error/failed handlers', async () => {
    const { createCleanupSessionsWorker } = await import('../worker.js');
    createCleanupSessionsWorker('redis://localhost:6379');

    const calls = MockWorker.mock.calls as unknown as [string, unknown, { connection: unknown; concurrency?: number }][];
    expect(calls[0]?.[0]).toBe('cleanup-sessions');
    expect(calls[0]?.[2].connection).toBeDefined();
    expect(calls[0]?.[2].concurrency).toBe(1);
    const eventNames = (mockWorkerOn.mock.calls as unknown as [string, unknown][]).map(c => c[0]);
    expect(eventNames).toEqual(expect.arrayContaining(['error', 'failed']));
  });

  it('prunes sessions that expired before now', async () => {
    const { createCleanupSessionsWorker } = await import('../worker.js');
    createCleanupSessionsWorker('redis://localhost:6379');

    const processor = (MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][])[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    const before = Date.now();
    await processor({ id: 'job-sessions-1' });

    expect(mockPruneExpiredSessions).toHaveBeenCalledOnce();
    const [now] = (mockPruneExpiredSessions.mock.calls as unknown as [Date][])[0] ?? [];
    expect(now).toBeInstanceOf(Date);
    expect(now!.getTime()).toBeGreaterThanOrEqual(before);
    expect(now!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('rethrows so BullMQ records the failure', async () => {
    mockPruneExpiredSessions.mockRejectedValueOnce(new Error('db down'));
    const { createCleanupSessionsWorker } = await import('../worker.js');
    createCleanupSessionsWorker('redis://localhost:6379');

    const processor = (MockWorker.mock.calls as unknown as [string, (job: { id?: string }) => Promise<void>, unknown][])[0]?.[1];
    if (!processor) throw new Error('Worker constructor was not called');

    await expect(processor({ id: 'job-sessions-2' })).rejects.toThrow('db down');
  });
});
