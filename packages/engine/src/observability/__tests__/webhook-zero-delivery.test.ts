import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// vi.mock factories are hoisted — do NOT reference module-scope consts here.

vi.mock('@calcloak/shared/observability/webhook-metrics', () => ({
  sumWebhookArrivals: vi.fn(),
  WEBHOOK_ARRIVAL_WINDOW_MINUTES: 60,
}));

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(),
}));

vi.mock('../../db/index.js', () => ({
  db: {},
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
  withScope: vi.fn((cb: (scope: { setTag: ReturnType<typeof vi.fn>; setExtra: ReturnType<typeof vi.fn> }) => void) => {
    cb({ setTag: vi.fn(), setExtra: vi.fn() });
  }),
}));

import * as Sentry from '@sentry/node';
import type { Redis } from 'ioredis';

import { createRepository } from '../../db/repository.js';
import logger from '../../lib/logger.js';
import { sumWebhookArrivals } from '@calcloak/shared/observability/webhook-metrics';
import { emitWebhookZeroDelivery, WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES } from '../webhook-zero-delivery.js';

// ─── helpers ─────────────────────────────────────────────────────────────────

function makeRedis(): Redis {
  return {} as Redis;
}

function setupRepo(opts: {
  googleSubs?: number;
  microsoftSubs?: number;
  googlePollChanges?: number;
  microsoftPollChanges?: number;
} = {}) {
  const mockRepo = {
    countWebhookSubscriptionsOlderThan: vi.fn().mockImplementation((provider: string) => {
      if (provider === 'google') return Promise.resolve(opts.googleSubs ?? 0);
      if (provider === 'microsoft') return Promise.resolve(opts.microsoftSubs ?? 0);
      return Promise.resolve(0);
    }),
    countPollDetectedChangesForSubscribedSource: vi.fn().mockImplementation((provider: string) => {
      if (provider === 'google') return Promise.resolve(opts.googlePollChanges ?? 0);
      if (provider === 'microsoft') return Promise.resolve(opts.microsoftPollChanges ?? 0);
      return Promise.resolve(0);
    }),
  };
  vi.mocked(createRepository).mockReturnValue(mockRepo as unknown as ReturnType<typeof createRepository>);
  return mockRepo;
}

// ─── emitWebhookZeroDelivery ──────────────────────────────────────────────────

describe('emitWebhookZeroDelivery', () => {
  // Stable setTag spy shared across all tests; re-assigned in beforeEach so
  // vi.clearAllMocks() resets call history without losing the reference.
  let setTagSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    setTagSpy = vi.fn();
    (vi.mocked(Sentry.withScope) as unknown as ReturnType<typeof vi.fn>).mockImplementation(
      (cb: (scope: { setTag: ReturnType<typeof vi.fn>; setExtra: ReturnType<typeof vi.fn> }) => void) => {
        cb({ setTag: setTagSpy, setExtra: vi.fn() });
      },
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('emits webhook_arrival_rate info log per provider', async () => {
    setupRepo({ googleSubs: 2, microsoftSubs: 1, googlePollChanges: 0, microsoftPollChanges: 0 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(5);

    await emitWebhookZeroDelivery(makeRedis());

    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const rateLogs = infoCalls.filter(([, msg]) => msg === 'webhook_arrival_rate');
    expect(rateLogs).toHaveLength(2);
    const providers = rateLogs.map(([fields]) => fields['provider']);
    expect(providers).toContain('google');
    expect(providers).toContain('microsoft');
  });

  it('webhook_arrival_rate log includes pollDetectedChanges field', async () => {
    setupRepo({ googleSubs: 1, microsoftSubs: 0, googlePollChanges: 3 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(5);

    await emitWebhookZeroDelivery(makeRedis());

    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const rateLogs = infoCalls.filter(([, msg]) => msg === 'webhook_arrival_rate');
    const googleLog = rateLogs.find(([f]) => f['provider'] === 'google');
    expect(googleLog?.[0]?.['pollDetectedChanges']).toBe(3);
  });

  it('does NOT warn when arrivals > 0 (healthy) — asymmetric: google=10 subs, microsoft=3 subs', async () => {
    setupRepo({ googleSubs: 10, microsoftSubs: 3, googlePollChanges: 5, microsoftPollChanges: 2 });
    vi.mocked(sumWebhookArrivals).mockImplementation((_redis, provider) => {
      if (provider === 'google') return Promise.resolve(8);
      return Promise.resolve(2); // microsoft
    });

    await emitWebhookZeroDelivery(makeRedis());

    expect(vi.mocked(logger.warn)).not.toHaveBeenCalled();
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  // ─── Quiet calendar: arrivals=0, no poll changes → no alert (key new case) ──

  it('quiet calendar: arrivals=0 + activeSubs>0 + 0 poll-detected changes → does NOT fire', async () => {
    setupRepo({ googleSubs: 3, microsoftSubs: 2, googlePollChanges: 0, microsoftPollChanges: 0 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(0);
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  // ─── Delivery gap: arrivals=0, poll caught changes → alert fires ─────────────

  it('delivery gap: arrivals=0 + activeSubs>0 + poll-detected-changes>0 → fires', async () => {
    setupRepo({ googleSubs: 3, microsoftSubs: 2, googlePollChanges: 2, microsoftPollChanges: 1 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(2);
    expect(vi.mocked(Sentry.withScope)).toHaveBeenCalledTimes(2);
    expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledTimes(2);
    const sentryCalls = vi.mocked(Sentry.captureMessage).mock.calls as unknown as [string, string][];
    for (const [, level] of sentryCalls) {
      expect(level).toBe('warning');
    }
    expect(setTagSpy).toHaveBeenCalledWith('alert_class', 'delivery_gap');
  });

  it('delivery gap fires only for the provider with both arrivals=0 and poll-detected-changes>0', async () => {
    // google: arrivals=10, microsoft: arrivals=0 + pollChanges=1
    setupRepo({ googleSubs: 5, microsoftSubs: 3, googlePollChanges: 0, microsoftPollChanges: 1 });
    vi.mocked(sumWebhookArrivals).mockImplementation((_redis, provider) => {
      if (provider === 'google') return Promise.resolve(10);
      return Promise.resolve(0); // microsoft
    });

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(1);
    const [fields] = zeroWarn[0] as unknown as [Record<string, unknown>];
    expect(fields['provider']).toBe('microsoft');
    expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledOnce();
    expect(setTagSpy).toHaveBeenCalledWith('alert_class', 'delivery_gap');
  });

  it('does NOT warn when activeSubs === 0 (quiet-install guard)', async () => {
    setupRepo({ googleSubs: 0, microsoftSubs: 0 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(0);
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  it('brand-new subscription (age < window) does NOT alarm even with poll-detected changes', async () => {
    // countWebhookSubscriptionsOlderThan returns 0 because the sub is younger than the cutoff
    setupRepo({ googleSubs: 0, microsoftSubs: 0, googlePollChanges: 5 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(0);
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  it('passes a cutoff Date to countWebhookSubscriptionsOlderThan approximately equal to now minus alert window', async () => {
    const mockRepo = setupRepo({ googleSubs: 1, microsoftSubs: 1, googlePollChanges: 0, microsoftPollChanges: 0 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(5);

    const before = Date.now();
    await emitWebhookZeroDelivery(makeRedis());
    const after = Date.now();

    const rawCalls = mockRepo.countWebhookSubscriptionsOlderThan.mock.calls as unknown as [string, Date][];
    expect(rawCalls.length).toBeGreaterThanOrEqual(1);
    const [, cutoff] = rawCalls[0] ?? [];
    const WINDOW_MS = WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES * 60 * 1000;
    expect(cutoff?.getTime()).toBeGreaterThanOrEqual(before - WINDOW_MS - 100);
    expect(cutoff?.getTime()).toBeLessThanOrEqual(after - WINDOW_MS + 100);
  });

  it('alert message text contains provider and window, and describes a delivery gap', async () => {
    setupRepo({ googleSubs: 3, microsoftSubs: 0, googlePollChanges: 2 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const sentryCalls = vi.mocked(Sentry.captureMessage).mock.calls as unknown as [string, string][];
    expect(sentryCalls).toHaveLength(1);
    const [msg] = sentryCalls[0] as unknown as [string];
    expect(msg).toContain('google');
    expect(msg).toContain(String(WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES));
    expect(msg).toContain('0 webhook arrivals');
  });

  it('Sentry.withScope is called with alert_class = delivery_gap tag on delivery gap', async () => {
    setupRepo({ googleSubs: 1, microsoftSubs: 0, googlePollChanges: 1 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    expect(vi.mocked(Sentry.withScope)).toHaveBeenCalledOnce();
    expect(setTagSpy).toHaveBeenCalledWith('alert_class', 'delivery_gap');
  });

  it('warning fields include provider, windowMinutes, activeSubscriptions, and pollDetectedChanges', async () => {
    setupRepo({ googleSubs: 7, microsoftSubs: 0, googlePollChanges: 3 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(1);
    const [fields] = zeroWarn[0] as unknown as [Record<string, unknown>];
    expect(fields['provider']).toBe('google');
    expect(fields['windowMinutes']).toBe(WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES);
    expect(fields['activeSubscriptions']).toBe(7);
    expect(fields['pollDetectedChanges']).toBe(3);
  });

  it('per-provider isolation: DB check for google throws, microsoft check still runs', async () => {
    const mockRepo = {
      countWebhookSubscriptionsOlderThan: vi.fn().mockImplementation((provider: string) => {
        if (provider === 'google') return Promise.reject(new Error('DB timeout'));
        return Promise.resolve(2); // microsoft has active subs
      }),
      countPollDetectedChangesForSubscribedSource: vi.fn().mockImplementation((provider: string) => {
        if (provider === 'microsoft') return Promise.resolve(0);
        return Promise.resolve(0);
      }),
    };
    vi.mocked(createRepository).mockReturnValue(mockRepo as unknown as ReturnType<typeof createRepository>);
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const checkFailed = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery_check_failed');
    expect(checkFailed).toHaveLength(1);
    const [failedFields] = checkFailed[0] as unknown as [Record<string, unknown>];
    expect(failedFields['provider']).toBe('google');

    // Microsoft check ran — quiet calendar (no poll changes) → no warning
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(0);
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  it('per-provider isolation: sumWebhookArrivals rejects for google, microsoft delivery gap still fires', async () => {
    setupRepo({ googleSubs: 3, microsoftSubs: 4, googlePollChanges: 0, microsoftPollChanges: 2 });
    vi.mocked(sumWebhookArrivals).mockImplementation((_redis, provider) => {
      if (provider === 'google') return Promise.reject(new Error('Redis error'));
      return Promise.resolve(0); // microsoft: 0 arrivals + poll changes → fires
    });

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];

    const checkFailed = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery_check_failed');
    expect(checkFailed).toHaveLength(1);
    const [failedFields] = checkFailed[0] as unknown as [Record<string, unknown>];
    expect(failedFields['provider']).toBe('google');

    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(1);
    const [zeroFields] = zeroWarn[0] as unknown as [Record<string, unknown>];
    expect(zeroFields['provider']).toBe('microsoft');
  });

  it('per-provider isolation: microsoft DB check throws, google check still runs', async () => {
    const mockRepo = {
      countWebhookSubscriptionsOlderThan: vi.fn().mockImplementation((provider: string) => {
        if (provider === 'microsoft') return Promise.reject(new Error('DB timeout'));
        return Promise.resolve(3); // google has active subs
      }),
      countPollDetectedChangesForSubscribedSource: vi.fn().mockImplementation((provider: string) => {
        if (provider === 'google') return Promise.resolve(0);
        return Promise.resolve(0);
      }),
    };
    vi.mocked(createRepository).mockReturnValue(mockRepo as unknown as ReturnType<typeof createRepository>);
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    const warnCalls = vi.mocked(logger.warn).mock.calls as unknown as [Record<string, unknown>, string][];
    const checkFailed = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery_check_failed');
    expect(checkFailed).toHaveLength(1);
    const [failedFields] = checkFailed[0] as unknown as [Record<string, unknown>];
    expect(failedFields['provider']).toBe('microsoft');

    // Google check ran — no poll changes → no delivery gap warning
    const zeroWarn = warnCalls.filter(([, msg]) => msg === 'webhook_zero_delivery');
    expect(zeroWarn).toHaveLength(0);
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
  });

  it('passes the redis instance to sumWebhookArrivals for each provider', async () => {
    setupRepo({ googleSubs: 1, microsoftSubs: 1 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(3);

    const redis = makeRedis();
    await emitWebhookZeroDelivery(redis);

    const calls = vi.mocked(sumWebhookArrivals).mock.calls as unknown as [Redis, string, number][];
    expect(calls).toHaveLength(2);
    const passedRedisInstances = calls.map(([r]) => r);
    expect(passedRedisInstances[0]).toBe(redis);
    expect(passedRedisInstances[1]).toBe(redis);
  });

  it('idle night / quiet calendar: 0 arrivals with active subs and no poll-detected changes does NOT alert', async () => {
    // This is the false-positive the old alert used to produce.
    // With the new gate, silence alone is not actionable.
    setupRepo({ googleSubs: 3, microsoftSubs: 2, googlePollChanges: 0, microsoftPollChanges: 0 });
    vi.mocked(sumWebhookArrivals).mockResolvedValue(0);

    await emitWebhookZeroDelivery(makeRedis());

    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
    expect(WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES).toBeGreaterThanOrEqual(240);
  });

  it('default window constant is >= 240 min, ensuring quiet nights do not self-alert', () => {
    // The WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES constant is read at module load time.
    // It must be large enough to survive an overnight idle gap without tripping the alert.
    expect(WEBHOOK_ZERO_DELIVERY_WINDOW_MINUTES).toBeGreaterThanOrEqual(240);
  });
});
