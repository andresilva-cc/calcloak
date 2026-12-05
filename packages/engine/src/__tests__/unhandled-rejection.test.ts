/**
 * Regression: a transient network error (connect ETIMEDOUT,
 * ioredis's "Connection is closed.", ECONNRESET, EPIPE) must not crash the engine — ioredis
 * and BullMQ already reconnect on their own. Any other unhandled rejection (including real
 * programming errors) must still fail fast: drain workers, log fatal, and exit(1).
 *
 * unified the classifier (formerly isTransientRedisError) into the shared
 * isTransientNetworkError. It also feeds every transient occurrence into the sustained-outage
 * escalation signal (observability/transientErrorEscalation.ts, mocked below) — that module's
 * own test suite covers the escalation logic itself; here we only assert the wiring: the
 * transient branch records an occurrence, the fatal branch does not.
 */

import type { MockInstance } from 'vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Mock all heavy dependencies so index.ts can be imported without side effects — same set as
// heartbeat.test.ts, since importing index.ts pulls in main()'s full import graph regardless
// of which export is exercised.

vi.mock('../db/index.js', () => ({ db: {} }));

vi.mock('../lib/crypto.js', () => ({
  encrypt: vi.fn((v: string) => `encrypted:${v}`),
  decrypt: vi.fn((v: string) => v.replace('encrypted:', '')),
}));

const mockLoggerWarn = vi.fn();
const mockLoggerFatal = vi.fn();
vi.mock('../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    fatal: mockLoggerFatal,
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
  createSubscribedSyncWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createRepointMappingWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
  createResetMappingWorker: vi.fn(() => ({ on: vi.fn(), close: vi.fn().mockResolvedValue(undefined) })),
}));

vi.mock('../sync/queue.js', () => ({
  getCleanupSyncHistoryQueue: vi.fn(() => ({})),
  getCleanupNotificationsQueue: vi.fn(() => ({})),
  getCleanupAuditEventsQueue: vi.fn(() => ({})),
  getWebhookRenewalQueue: vi.fn(() => ({})),
  getNeedsReauthGaugeQueue: vi.fn(() => ({})),
  getSyncQueue: vi.fn(() => ({})),
  getWindowRefreshQueue: vi.fn(() => ({})),
  getSubscribedSyncQueue: vi.fn(() => ({})),
  scheduleCleanupSyncHistory: vi.fn().mockResolvedValue(undefined),
  scheduleCleanupNotifications: vi.fn().mockResolvedValue(undefined),
  scheduleCleanupAuditEvents: vi.fn().mockResolvedValue(undefined),
  scheduleWebhookRenewal: vi.fn().mockResolvedValue(undefined),
  scheduleNeedsReauthGauge: vi.fn().mockResolvedValue(undefined),
}));

const mockCaptureException = vi.fn();
vi.mock('@sentry/node', () => ({
  init: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
  captureException: mockCaptureException,
  captureMessage: vi.fn(),
}));

vi.mock('@calcloak/shared/observability/sentry-scrub', () => ({
  scrubSentryEvent: vi.fn((e: unknown) => e),
}));

const mockRecordTransientNetworkError = vi.fn();
vi.mock('../observability/transientErrorEscalation.js', () => ({
  recordTransientNetworkError: mockRecordTransientNetworkError,
}));

describe('createUnhandledRejectionHandler', () => {
  let exitSpy: MockInstance<typeof process.exit>;

  beforeEach(() => {
    vi.resetModules();
    mockCaptureException.mockClear();
    mockLoggerWarn.mockClear();
    mockLoggerFatal.mockClear();
    mockRecordTransientNetworkError.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('does NOT drain workers or exit for a transient network error (connect ETIMEDOUT)', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const drainWorkers = vi.fn().mockResolvedValue(true);
    const handler = createUnhandledRejectionHandler(drainWorkers);

    const err = new Error('connect ETIMEDOUT') as NodeJS.ErrnoException;
    err.code = 'ETIMEDOUT';
    handler(err);

    await Promise.resolve();
    await Promise.resolve();

    expect(drainWorkers).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();
    expect(mockLoggerFatal).not.toHaveBeenCalled();
  });

  it('logs a warning and reports to Sentry at warning level for a transient network error', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const handler = createUnhandledRejectionHandler(vi.fn().mockResolvedValue(true));

    const err = new Error('Connection is closed.');
    handler(err);

    expect(mockLoggerWarn).toHaveBeenCalledWith(
      expect.objectContaining({ err }),
      expect.stringContaining('transient'),
    );
    expect(mockCaptureException).toHaveBeenCalledWith(err, { level: 'warning' });
  });

  it('drains workers, logs fatal, and exits(1) for a non-transient (unexpected) rejection', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const drainWorkers = vi.fn().mockResolvedValue(true);
    const handler = createUnhandledRejectionHandler(drainWorkers);

    const err = new TypeError('Cannot read properties of undefined');
    handler(err);

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });

    expect(drainWorkers).toHaveBeenCalledWith(5_000);
    expect(mockLoggerFatal).toHaveBeenCalledWith(expect.objectContaining({ err }), 'Unhandled promise rejection');
    expect(mockCaptureException).toHaveBeenCalledWith(err);
  });

  it('treats a non-Error rejection reason (e.g. a plain string) as fatal', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const drainWorkers = vi.fn().mockResolvedValue(true);
    const handler = createUnhandledRejectionHandler(drainWorkers);

    handler('something went wrong');

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  it('a transient error does not consume the listener — a later fatal rejection still exits', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const drainWorkers = vi.fn().mockResolvedValue(true);
    const handler = createUnhandledRejectionHandler(drainWorkers);

    handler(new Error('connect ETIMEDOUT'));
    await Promise.resolve();
    expect(exitSpy).not.toHaveBeenCalled();

    handler(new Error('boom — genuinely unexpected'));

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
  });

  it('a second unhandled rejection after a fatal one is a no-op (isShuttingDown guard)', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const drainWorkers = vi.fn().mockResolvedValue(true);
    const handler = createUnhandledRejectionHandler(drainWorkers);

    handler(new Error('first fatal'));
    await vi.waitFor(() => {
      expect(drainWorkers).toHaveBeenCalledTimes(1);
    });

    handler(new Error('second fatal — should be ignored, already shutting down'));
    await Promise.resolve();

    expect(drainWorkers).toHaveBeenCalledTimes(1);
  });
});

// the transient branch feeds the sustained-outage escalation signal; the fatal branch
// must not (a non-transient error isn't part of a "transient error" outage signal). The
// escalation logic itself (duration/threshold/cooldown behavior) is covered by
// observability/__tests__/transientErrorEscalation.test.ts — this is wiring-only.
describe('sustained-outage escalation wiring', () => {
  let exitSpy: MockInstance<typeof process.exit>;

  beforeEach(() => {
    vi.resetModules();
    mockCaptureException.mockClear();
    mockLoggerWarn.mockClear();
    mockLoggerFatal.mockClear();
    mockRecordTransientNetworkError.mockClear();
    exitSpy = vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
  });

  afterEach(() => {
    exitSpy.mockRestore();
  });

  it('records a transient-network-error occurrence for a transient error', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const handler = createUnhandledRejectionHandler(vi.fn().mockResolvedValue(true));

    const err = new Error('connect ETIMEDOUT') as NodeJS.ErrnoException;
    err.code = 'ETIMEDOUT';
    handler(err);

    expect(mockRecordTransientNetworkError).toHaveBeenCalledOnce();
  });

  it('does NOT record an occurrence for a non-transient (fatal) error', async () => {
    const { createUnhandledRejectionHandler } = await import('../index.js');
    const handler = createUnhandledRejectionHandler(vi.fn().mockResolvedValue(true));

    handler(new TypeError('Cannot read properties of undefined'));

    await vi.waitFor(() => {
      expect(exitSpy).toHaveBeenCalledWith(1);
    });
    expect(mockRecordTransientNetworkError).not.toHaveBeenCalled();
  });
});
