import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock all heavy dependencies so index.ts can be imported without side effects

vi.mock('../db/index.js', () => ({ db: {} }));

vi.mock('../lib/crypto.js', () => ({
  encrypt: vi.fn((v: string) => `encrypted:${v}`),
  decrypt: vi.fn((v: string) => v.replace('encrypted:', '')),
}));

vi.mock('../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
  },
}));

vi.mock('../db/repository.js', () => ({
  createRepository: vi.fn(),
}));

vi.mock('../sync/worker.js', () => ({
  createSyncWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createWindowRefreshWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createCleanupSyncHistoryWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createCleanupNotificationsWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createWebhookRenewalWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createWebhookSubscribeWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createWebhookReauthorizeWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createCleanupMappingWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createCleanupAccountWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createCalendarRefreshWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createNeedsReauthGaugeWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createCleanupAuditEventsWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
}));

vi.mock('../sync/queue.js', () => ({
  getCleanupSyncHistoryQueue: vi.fn(() => ({})),
  getCleanupNotificationsQueue: vi.fn(() => ({})),
  getCleanupAuditEventsQueue: vi.fn(() => ({})),
  getWebhookRenewalQueue: vi.fn(() => ({})),
  getNeedsReauthGaugeQueue: vi.fn(() => ({})),
  scheduleCleanupSyncHistory: vi.fn().mockResolvedValue(undefined),
  scheduleCleanupNotifications: vi.fn().mockResolvedValue(undefined),
  scheduleCleanupAuditEvents: vi.fn().mockResolvedValue(undefined),
  scheduleWebhookRenewal: vi.fn().mockResolvedValue(undefined),
  scheduleNeedsReauthGauge: vi.fn().mockResolvedValue(undefined),
}));

const mockCaptureMessage = vi.fn();
vi.mock('@sentry/node', () => ({
  init: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  captureException: vi.fn(),
  captureMessage: mockCaptureMessage,
}));

vi.mock('@calcloak/shared/observability/sentry-scrub', () => ({
  scrubSentryEvent: vi.fn((e: unknown) => e),
}));

import { createRepository } from '../db/repository.js';

describe('writeHeartbeat', () => {
  let upsertHeartbeatMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.resetModules();
    upsertHeartbeatMock = vi.fn().mockResolvedValue(undefined);
    vi.mocked(createRepository).mockReturnValue({
      upsertHeartbeat: upsertHeartbeatMock,
    } as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('calls repo.upsertHeartbeat with service=engine, current pid, and commitSha from env', async () => {
    vi.stubEnv('RELEASE_SHA', 'test-sha');
    const { writeHeartbeat } = await import('../index.js');
    await writeHeartbeat();
    expect(upsertHeartbeatMock).toHaveBeenCalledOnce();
    const calls = upsertHeartbeatMock.mock.calls as unknown as [{ service: string; pid: number; commitSha: string; lastHeartbeatAt: Date }][];
    const arg = calls[0]?.[0];
    expect(arg?.service).toBe('engine');
    expect(arg?.pid).toBe(process.pid);
    expect(arg?.commitSha).toBe('test-sha');
    expect(arg?.lastHeartbeatAt).toBeInstanceOf(Date);
  });

  it('falls back to commitSha=dev when no release SHA is set', async () => {
    vi.stubEnv('RELEASE_SHA', undefined as unknown as string);
    vi.stubEnv('RAILWAY_GIT_COMMIT_SHA', undefined as unknown as string);
    const { writeHeartbeat } = await import('../index.js');
    await writeHeartbeat();
    const calls = upsertHeartbeatMock.mock.calls as unknown as [{ commitSha: string }][];
    expect(calls[0]?.[0]?.commitSha).toBe('dev');
  });

  it('swallows upsertHeartbeat errors without throwing (best-effort)', async () => {
    upsertHeartbeatMock.mockRejectedValueOnce(new Error('db connection refused'));
    const { writeHeartbeat } = await import('../index.js');
    await expect(writeHeartbeat()).resolves.toBeUndefined();
  });
});

// WB5: warnIfWebhookCallbackUnset — loud-once Sentry+logger warning when env var absent
describe('warnIfWebhookCallbackUnset', () => {
  beforeEach(() => {
    vi.resetModules();
    mockCaptureMessage.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    mockCaptureMessage.mockClear();
  });

  it('returns true and calls Sentry.captureMessage with warning severity when env var is absent', async () => {
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', undefined as unknown as string);
    const { warnIfWebhookCallbackUnset } = await import('../index.js');

    const result = warnIfWebhookCallbackUnset({ });

    expect(result).toBe(true);
    expect(mockCaptureMessage).toHaveBeenCalledOnce();
    const [msg, level] = (mockCaptureMessage.mock.calls as unknown as [string, string][])[0] ?? [];
    expect(msg).toContain('WEBHOOK_CALLBACK_BASE_URL not set');
    expect(level).toBe('warning');
  });

  it('returns true and emits warning when env var is empty string', async () => {
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', '');
    const { warnIfWebhookCallbackUnset } = await import('../index.js');

    const result = warnIfWebhookCallbackUnset({ WEBHOOK_CALLBACK_BASE_URL: '' });

    expect(result).toBe(true);
    expect(mockCaptureMessage).toHaveBeenCalledOnce();
  });

  it('returns false and does NOT call Sentry.captureMessage when env var is set', async () => {
    const { warnIfWebhookCallbackUnset } = await import('../index.js');

    const result = warnIfWebhookCallbackUnset({ WEBHOOK_CALLBACK_BASE_URL: 'https://example.com' });

    expect(result).toBe(false);
    expect(mockCaptureMessage).not.toHaveBeenCalled();
  });
});

describe('upsertHeartbeat mock store — writes and updates singleton', () => {
  it('stores the row and getHeartbeat retrieves it', async () => {
    const { createTestSetup } = await import('../sync/__tests__/helpers.js');
    const { repo, store } = createTestSetup();
    const ts = new Date('2026-01-01T00:00:00Z');
    await repo.upsertHeartbeat({ service: 'engine', lastHeartbeatAt: ts, pid: 42, commitSha: 'abc' });
    expect(store.workerHeartbeats.get('engine')).toBeDefined();
    const row = await repo.getHeartbeat('engine');
    expect(row?.service).toBe('engine');
    expect(row?.pid).toBe(42);
    expect(row?.commitSha).toBe('abc');
    expect(row?.lastHeartbeatAt).toBe(ts);
  });

  it('updates an existing row (singleton behaviour)', async () => {
    const { createTestSetup } = await import('../sync/__tests__/helpers.js');
    const { repo } = createTestSetup();
    const ts1 = new Date('2026-01-01T00:00:00Z');
    const ts2 = new Date('2026-01-01T00:00:30Z');
    await repo.upsertHeartbeat({ service: 'engine', lastHeartbeatAt: ts1, pid: 1, commitSha: 'v1' });
    await repo.upsertHeartbeat({ service: 'engine', lastHeartbeatAt: ts2, pid: 2, commitSha: 'v2' });
    const row = await repo.getHeartbeat('engine');
    expect(row?.lastHeartbeatAt).toBe(ts2);
    expect(row?.pid).toBe(2);
    expect(row?.commitSha).toBe('v2');
  });
});
