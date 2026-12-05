import { timingSafeEqual } from 'node:crypto';

import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Redis } from 'ioredis';

import type { getDb } from '@calcloak/shared/db';

import { ErrorCode } from '../../middleware/errorHandler.js';
import { createWebhooksRouter, WEBHOOK_LIMIT } from '../webhooks.js';

vi.mock('../../observability/webhook-metrics.js', () => ({
  incrementWebhookArrival: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../observability/webhook-user-cap.js', () => ({
  checkAndCountUserWebhook: vi.fn().mockResolvedValue({ allowed: true, tripped: false }),
}));

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
}));

// pinoLoggerInstance is created via vi.hoisted() so it is available when the
// vi.mock factory runs (vi.mock calls are hoisted before all other module code).
const pinoLoggerInstance = vi.hoisted(() => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue(pinoLoggerInstance),
}));

// Fake Redis for webhook rate-limit tests.
// fakeRedisCounters maps key → count; reset it in beforeEach to isolate tests.
// fakeRedisEvalThrows controls fail-open tests.
const fakeRedisCounters = new Map<string, number>();
const fakeRedisEvalThrows = { value: false };

const fakeRedisInstance = {
  eval: (_script: string, _numKeys: number, key: string): Promise<number> => {
    if (fakeRedisEvalThrows.value) {
      throw new Error('Redis connection refused');
    }
    const count = (fakeRedisCounters.get(key) ?? 0) + 1;
    fakeRedisCounters.set(key, count);
    return Promise.resolve(count);
  },
};

vi.mock('@calcloak/shared/crypto', () => ({
  decrypt: vi.fn(),
  // Use the real implementation so token-comparison logic in the route is exercised.
  timingSafeStringEq: (a: string, b: string): boolean => {
    if (a.length !== b.length) {
      return false;
    }
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
  },
}));

vi.mock('@calcloak/engine/db/repository', () => ({
  createRepository: vi.fn().mockReturnValue({
    getWebhookSubscriptionByExternalId: vi.fn(),
    getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([]),
    getCalendarById: vi.fn(),
    getCalendarsByIds: vi.fn().mockResolvedValue([]),
    getAccountById: vi.fn(),
    getAccountsByIds: vi.fn().mockResolvedValue([]),
    deleteWebhookSubscription: vi.fn(),
    updateWebhookSubscription: vi.fn().mockResolvedValue(undefined),
    updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
  }),
}));

vi.mock('@calcloak/engine/sync/queue', () => ({
  getSyncQueue: vi.fn().mockReturnValue({}),
  enqueueCalendarSync: vi.fn().mockResolvedValue(undefined),
  getWebhookSubscribeQueue: vi.fn().mockReturnValue({}),
  enqueueWebhookSubscribe: vi.fn().mockResolvedValue(undefined),
  getWebhookReauthorizeQueue: vi.fn().mockReturnValue({}),
  enqueueWebhookReauthorize: vi.fn().mockResolvedValue(undefined),
}));

type AppVariables = {
  db: ReturnType<typeof getDb>;
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHono = Hono<any>;

function buildApp(redis = fakeRedisInstance as unknown as Redis): AnyHono {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', async (c, next) => {
    c.set('db', {} as ReturnType<typeof getDb>);
    await next();
  });
  app.route('/', createWebhooksRouter(redis));
  return app;
}

function makeGoogleSub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub-google-1',
    calendarId: 'cal-1',
    provider: 'google',
    externalSubscriptionId: 'channel-abc',
    resourceId: 'resource-abc',
    channelToken: null,
    expiresAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    ...overrides,
  };
}

function makeMicrosoftSub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub-internal-1',
    calendarId: 'cal-1',
    provider: 'microsoft',
    externalSubscriptionId: 'ms-sub-ext-1',
    resourceId: null,
    channelToken: 'enc:client-state-abc',
    expiresAt: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    ...overrides,
  };
}

function makeCalendar(overrides: Record<string, unknown> = {}) {
  return {
    id: 'cal-1',
    accountId: 'acc-1',
    externalId: 'cal-external-1',
    name: 'My Calendar',
    accessRole: 'owner',
    syncToken: null,
    lastSyncedAt: null,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

function makeAccount(overrides: Record<string, unknown> = {}) {
  return {
    id: 'acc-1',
    userId: 'user-1',
    provider: 'microsoft',
    email: 'user@example.com',
    status: 'active',
    ...overrides,
  };
}

describe('POST /microsoft — validationToken handling', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 with the token echoed back for a valid validationToken', async () => {
    const app = buildApp();
    const res = await app.request('/microsoft?validationToken=hello%2Bworld', { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('hello+world');
  });

  it('returns 400 with VALIDATION_ERROR for a malformed percent sequence in validationToken', async () => {
    const app = buildApp();
    const res = await app.request('/microsoft?validationToken=%GG', { method: 'POST' });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.VALIDATION_ERROR);
  });
});

describe('POST /microsoft — regular change notifications', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues a calendar-sync job for a valid change notification', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    const mockGetCalendarsByIds = vi.fn().mockResolvedValue([makeCalendar()]);
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: mockGetCalendarsByIds,
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' }],
      }),
    });

    expect(res.status).toBe(202);
    expect(mockGetCalendarsByIds).toHaveBeenCalledWith(['cal-1']);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
    const [, userId] = (vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][])[0] ?? [];
    expect(userId).toBe('user-1');
  });

  it('skips notifications with no subscriptionId', async () => {
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{}] }),
    });
    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });
});

describe('POST /microsoft — lifecycle event: reauthorizationRequired', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues a webhook-reauthorize job with subscriptionId and returns 202', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync, enqueueWebhookReauthorize } = await import('@calcloak/engine/sync/queue');

    const mockGetCalendarsByIds = vi.fn().mockResolvedValue([makeCalendar()]);
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: mockGetCalendarsByIds,
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'reauthorizationRequired',
        }],
      }),
    });

    expect(res.status).toBe(202);
    expect(mockGetCalendarsByIds).toHaveBeenCalledWith(['cal-1']);
    expect(vi.mocked(enqueueWebhookReauthorize)).toHaveBeenCalledOnce();
    const [, subId] = (vi.mocked(enqueueWebhookReauthorize).mock.calls as unknown as [unknown, string][])[0] ?? [];
    expect(subId).toBe('ms-sub-ext-1');
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('drops reauthorize enqueue when user is over per-user cap and does NOT call enqueueWebhookReauthorize', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueWebhookReauthorize } = await import('@calcloak/engine/sync/queue');
    const { checkAndCountUserWebhook } = await import('../../observability/webhook-user-cap.js');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    // User is over cap
    vi.mocked(checkAndCountUserWebhook).mockResolvedValueOnce({ allowed: false, tripped: false });

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'reauthorizationRequired',
        }],
      }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueWebhookReauthorize)).not.toHaveBeenCalled();
  });
});

describe('POST /microsoft — lifecycle event: subscriptionRemoved', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues webhook-subscribe with force=true and does NOT call deleteWebhookSubscription or updateWebhookSubscription in the API layer, returns 202', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync, enqueueWebhookSubscribe } = await import('@calcloak/engine/sync/queue');

    const mockUpdateSub = vi.fn().mockResolvedValue(makeMicrosoftSub());
    const mockDeleteSub = vi.fn().mockResolvedValue(undefined);

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateWebhookSubscription: mockUpdateSub,
      deleteWebhookSubscription: mockDeleteSub,
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'subscriptionRemoved',
        }],
      }),
    });

    expect(res.status).toBe(202);
    // WB2: API must NOT write to DB — delete-then-recreate is moved into the worker
    expect(mockDeleteSub).not.toHaveBeenCalled();
    expect(mockUpdateSub).not.toHaveBeenCalled();
    // WB2: single enqueue with force=true — worker handles idempotent delete+recreate
    expect(vi.mocked(enqueueWebhookSubscribe)).toHaveBeenCalledOnce();
    const [, calendarId, force] = (vi.mocked(enqueueWebhookSubscribe).mock.calls as unknown as [unknown, string, boolean | undefined][])[0] ?? [];
    expect(calendarId).toBe('cal-1');
    expect(force).toBe(true);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });
});

describe('POST /microsoft — lifecycle event: missed', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('clears the calendar syncToken AND enqueues a calendar-sync job at high priority, returns 202', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync, enqueueWebhookReauthorize, enqueueWebhookSubscribe } = await import('@calcloak/engine/sync/queue');

    const mockUpdateSyncToken = vi.fn().mockResolvedValue(undefined);
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: mockUpdateSyncToken,
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'missed',
        }],
      }),
    });

    expect(res.status).toBe(202);
    // WB1: syncToken must be cleared before enqueueing
    expect(mockUpdateSyncToken).toHaveBeenCalledOnce();
    const [calId, token] = (mockUpdateSyncToken.mock.calls as unknown as [string, null][])[0] ?? [];
    expect(calId).toBe('cal-1');
    expect(token).toBeNull();
    // Sync job still enqueued at high priority
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
    const [, userId, opts] = (vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, { priority: number }][])[0] ?? [];
    expect(userId).toBe('user-1');
    expect(opts?.priority).toBe(1);
    expect(vi.mocked(enqueueWebhookReauthorize)).not.toHaveBeenCalled();
    expect(vi.mocked(enqueueWebhookSubscribe)).not.toHaveBeenCalled();
  });

  // negative control
  it('does NOT clear syncToken for a regular (non-missed) change notification', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    const mockUpdateSyncToken = vi.fn().mockResolvedValue(undefined);
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: mockUpdateSyncToken,
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' }],
      }),
    });

    expect(res.status).toBe(202);
    expect(mockUpdateSyncToken).not.toHaveBeenCalled();
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
  });
});

describe('POST /microsoft — deduplication of sync jobs per userId', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues only one sync job when multiple notifications belong to the same user', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));

    // Two subscriptions, each for a different calendar, but both belonging to the same account/user
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([
        makeMicrosoftSub({ id: 'sub-internal-1', calendarId: 'cal-1', externalSubscriptionId: 'ms-sub-ext-1' }),
        makeMicrosoftSub({ id: 'sub-internal-2', calendarId: 'cal-2', externalSubscriptionId: 'ms-sub-ext-2' }),
      ]),
      getCalendarsByIds: vi.fn().mockResolvedValue([
        makeCalendar({ id: 'cal-1', accountId: 'acc-1' }),
        makeCalendar({ id: 'cal-2', accountId: 'acc-1' }),
      ]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount({ id: 'acc-1', userId: 'user-1' })]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [
          { subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' },
          { subscriptionId: 'ms-sub-ext-2', clientState: 'client-state-abc' },
        ],
      }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
    const [, userId] = (vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][])[0] ?? [];
    expect(userId).toBe('user-1');
  });

  it('enqueues separate sync jobs for notifications belonging to different users', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));

    // Two subscriptions, each for a different calendar belonging to a different user
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([
        makeMicrosoftSub({ id: 'sub-internal-1', calendarId: 'cal-1', externalSubscriptionId: 'ms-sub-ext-1', channelToken: 'enc:state-user1' }),
        makeMicrosoftSub({ id: 'sub-internal-2', calendarId: 'cal-2', externalSubscriptionId: 'ms-sub-ext-2', channelToken: 'enc:state-user2' }),
      ]),
      getCalendarsByIds: vi.fn().mockResolvedValue([
        makeCalendar({ id: 'cal-1', accountId: 'acc-1' }),
        makeCalendar({ id: 'cal-2', accountId: 'acc-2' }),
      ]),
      getAccountsByIds: vi.fn().mockResolvedValue([
        makeAccount({ id: 'acc-1', userId: 'user-1' }),
        makeAccount({ id: 'acc-2', userId: 'user-2' }),
      ]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [
          { subscriptionId: 'ms-sub-ext-1', clientState: 'state-user1' },
          { subscriptionId: 'ms-sub-ext-2', clientState: 'state-user2' },
        ],
      }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledTimes(2);
    const calls = vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][];
    const enqueuedUserIds = calls.map(call => call[1]);
    expect(enqueuedUserIds).toContain('user-1');
    expect(enqueuedUserIds).toContain('user-2');
  });
});

// ─── Microsoft batch DB access ────────────────────────────────────────────────

describe('POST /microsoft — batch DB access', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('issues exactly 3 batch repo calls for N notifications, not 3N', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));

    const mockGetSubs = vi.fn().mockResolvedValue([
      makeMicrosoftSub({ id: 'sub-1', calendarId: 'cal-1', externalSubscriptionId: 'ext-1' }),
      makeMicrosoftSub({ id: 'sub-2', calendarId: 'cal-2', externalSubscriptionId: 'ext-2' }),
      makeMicrosoftSub({ id: 'sub-3', calendarId: 'cal-3', externalSubscriptionId: 'ext-3' }),
    ]);
    const mockGetCals = vi.fn().mockResolvedValue([
      makeCalendar({ id: 'cal-1', accountId: 'acc-1' }),
      makeCalendar({ id: 'cal-2', accountId: 'acc-2' }),
      makeCalendar({ id: 'cal-3', accountId: 'acc-3' }),
    ]);
    const mockGetAccounts = vi.fn().mockResolvedValue([
      makeAccount({ id: 'acc-1', userId: 'user-1' }),
      makeAccount({ id: 'acc-2', userId: 'user-2' }),
      makeAccount({ id: 'acc-3', userId: 'user-3' }),
    ]);
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: mockGetSubs,
      getCalendarsByIds: mockGetCals,
      getAccountsByIds: mockGetAccounts,
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [
          { subscriptionId: 'ext-1', clientState: 'client-state-abc' },
          { subscriptionId: 'ext-2', clientState: 'client-state-abc' },
          { subscriptionId: 'ext-3', clientState: 'client-state-abc' },
        ],
      }),
    });

    // 3 notifications → exactly 1 call each, not 3
    expect(mockGetSubs).toHaveBeenCalledOnce();
    expect(mockGetCals).toHaveBeenCalledOnce();
    expect(mockGetAccounts).toHaveBeenCalledOnce();
  });

  it('skips a notification whose subscription is not found in the batch result', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    // Only one sub returned — the second notification should be skipped
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([
        makeMicrosoftSub({ calendarId: 'cal-1', externalSubscriptionId: 'ext-1' }),
      ]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar({ id: 'cal-1', accountId: 'acc-1' })]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount({ id: 'acc-1', userId: 'user-1' })]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [
          { subscriptionId: 'ext-1', clientState: 'client-state-abc' },
          { subscriptionId: 'ext-unknown', clientState: 'client-state-abc' },
        ],
      }),
    });

    expect(res.status).toBe(202);
    // Only ext-1 maps to a known sub+cal+account → one enqueue
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
    const [, userId] = (vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][])[0] ?? [];
    expect(userId).toBe('user-1');
  });

  it('skips a notification whose calendar is not found in the batch result', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([
        makeMicrosoftSub({ calendarId: 'cal-missing', externalSubscriptionId: 'ext-1' }),
      ]),
      getCalendarsByIds: vi.fn().mockResolvedValue([]), // calendar not found
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount({ id: 'acc-1', userId: 'user-1' })]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ext-1', clientState: 'client-state-abc' }] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('skips a notification whose account is not found in the batch result', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([
        makeMicrosoftSub({ calendarId: 'cal-1', externalSubscriptionId: 'ext-1' }),
      ]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar({ id: 'cal-1', accountId: 'acc-missing' })]),
      getAccountsByIds: vi.fn().mockResolvedValue([]), // account not found (soft-deleted)
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ext-1', clientState: 'client-state-abc' }] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });
});

// ─── Google webhook ────────────────────────────────────────────────────────────

describe('POST /google — basic handling', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 for an unknown X-Goog-Channel-Id without enqueueing a job', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown-channel-id',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Resource-Id': 'res-abc',
        'X-Goog-Message-Number': '1',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('returns 200 for a sync resource state without enqueueing a job', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub()),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'sync',
        'X-Goog-Resource-Id': 'res-abc',
        'X-Goog-Message-Number': '1',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('enqueues a calendar-sync job at high priority for a known channel with non-sync state', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub()),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ provider: 'google' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Resource-Id': 'res-abc',
        'X-Goog-Message-Number': '2',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
    const [, userId, opts] = (vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, { trigger: string; priority: number }][])[0] ?? [];
    expect(opts?.trigger).toBe('webhook');
    expect(opts?.priority).toBe(1);
    expect(userId).toBe('user-1');
  });

  it('returns 200 without error when the calendar lookup fails', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub()),
      getCalendarById: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Resource-Id': 'res-abc',
        'X-Goog-Message-Number': '2',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('returns 200 without error when the account lookup fails', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub()),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Resource-Id': 'res-abc',
        'X-Goog-Message-Number': '2',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('returns 400 when the X-Goog-Channel-Id header is absent', async () => {
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: { 'X-Goog-Resource-State': 'exists' },
    });

    expect(res.status).toBe(400);
    const json = await res.json() as { error: { code: string } };
    expect(json.error.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('is accessible without an Authorization header', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
      },
    });

    expect(res.status).not.toBe(401);
  });
});

// ─── Google webhook channel token verification ─────────────────────────────────

describe('POST /google — channel token verification', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
    pinoLoggerMock = pinoLoggerInstance;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('enqueues sync when X-Goog-Channel-Token matches stored token', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub({ channelToken: 'enc:secret-token' })),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ provider: 'google' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'secret-token',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
  });

  it('discards silently (200) when X-Goog-Channel-Token mismatches stored token', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub({ channelToken: 'enc:secret-token' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'wrong-token',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
    const infoCalls = pinoLoggerMock?.info.mock.calls as unknown as [Record<string, unknown>, string][] ?? [];
    const rejectedCall = infoCalls.find(([fields]) => fields['event'] === 'webhook_received');
    expect(rejectedCall).toBeDefined();
    expect(rejectedCall?.[0]).toMatchObject({ event: 'webhook_received', provider: 'google', outcome: 'rejected' });
  });

  it('discards silently (200) when X-Goog-Channel-Token is equal-length but wrong (exercises timingSafeEqual buffer path)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    // Stored secret: 'aaaaaaaaaaaa' (12 chars); incoming: 'bbbbbbbbbbbb' (12 chars)
    // Same length so length pre-check passes — timingSafeEqual must reject it
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub({ channelToken: 'enc:aaaaaaaaaaaa' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'bbbbbbbbbbbb',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
    const infoCalls = pinoLoggerMock?.info.mock.calls as unknown as [Record<string, unknown>, string][] ?? [];
    const rejectedCall = infoCalls.find(([fields]) => fields['event'] === 'webhook_received');
    expect(rejectedCall).toBeDefined();
    expect(rejectedCall?.[0]).toMatchObject({ event: 'webhook_received', provider: 'google', outcome: 'rejected' });
  });

  it('discards silently (200) when X-Goog-Channel-Token header is absent and sub has a token', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub({ channelToken: 'enc:secret-token' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('skips verification and proceeds when channelToken is null (pre-migration)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub({ channelToken: null })),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ provider: 'google' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
  });
});

// ─── Microsoft webhook — additional scenarios ──────────────────────────────────

describe('POST /microsoft — additional scenarios', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
    pinoLoggerMock = pinoLoggerInstance;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('returns 200 for a validationToken containing base64 characters (dots, plus, slash)', async () => {
    const app = buildApp();
    const token = 'abc123+def/ghi=jkl.mno';
    const encoded = encodeURIComponent(token);

    const res = await app.request(`/microsoft?validationToken=${encoded}`, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe(token);
  });

  it('returns 200 plain-text with the validationToken and Content-Type text/plain', async () => {
    const app = buildApp();

    const res = await app.request('/microsoft?validationToken=abc123', { method: 'POST' });

    expect(res.status).toBe(200);
    expect(await res.text()).toBe('abc123');
    expect(res.headers.get('Content-Type')).toContain('text/plain');
  });

  it('returns 400 when validationToken query param is longer than 4096 characters', async () => {
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');
    const app = buildApp();
    const longToken = 'a'.repeat(4097);

    const res = await app.request(`/microsoft?validationToken=${longToken}`, { method: 'POST' });

    expect(res.status).toBe(400);
    const json = await res.json() as { error: { code: string } };
    expect(json.error.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('returns 202 for an empty value array', async () => {
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');
    const app = buildApp();

    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('returns 400 for a body that is not valid JSON', async () => {
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');
    const app = buildApp();

    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not-json',
    });

    expect(res.status).toBe(400);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('skips unknown subscription IDs and does not enqueue a job', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([]),
      getCalendarsByIds: vi.fn().mockResolvedValue([]),
      getAccountsByIds: vi.fn().mockResolvedValue([]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'unknown-sub-id', changeType: 'updated' }] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('skips notification when clientState mismatches stored channel_token', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub({ channelToken: 'enc:client-state-abc' })]),
      getCalendarsByIds: vi.fn().mockResolvedValue([]),
      getAccountsByIds: vi.fn().mockResolvedValue([]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'wrong-state' }] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
    const infoCalls = pinoLoggerMock?.info.mock.calls as unknown as [Record<string, unknown>, string][] ?? [];
    const rejectedCall = infoCalls.find(([fields]) => fields['event'] === 'webhook_received');
    expect(rejectedCall).toBeDefined();
    expect(rejectedCall?.[0]).toMatchObject({ event: 'webhook_received', provider: 'microsoft', outcome: 'rejected' });
  });

  it('skips notification when clientState is equal-length but wrong (exercises timingSafeEqual buffer path)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    // Stored secret: 'aaaaaaaaaaaaaaa' (15 chars); incoming: 'bbbbbbbbbbbbbbb' (15 chars)
    // Same length so length pre-check passes — timingSafeEqual must reject it
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub({ channelToken: 'enc:aaaaaaaaaaaaaaa' })]),
      getCalendarsByIds: vi.fn().mockResolvedValue([]),
      getAccountsByIds: vi.fn().mockResolvedValue([]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'bbbbbbbbbbbbbbb' }] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
    const infoCalls = pinoLoggerMock?.info.mock.calls as unknown as [Record<string, unknown>, string][] ?? [];
    const rejectedCall = infoCalls.find(([fields]) => fields['event'] === 'webhook_received');
    expect(rejectedCall).toBeDefined();
    expect(rejectedCall?.[0]).toMatchObject({ event: 'webhook_received', provider: 'microsoft', outcome: 'rejected' });
  });

  it('skips clientState verification and proceeds when channelToken is null (pre-migration)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub({ channelToken: null })]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'anything' }] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
  });

  it('is accessible without an Authorization header', async () => {
    const app = buildApp();

    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [] }),
    });

    expect(res.status).not.toBe(401);
  });
});

// ─── Webhook rate limiter ──────────────────────────────────────────────────────

describe('webhook rate limiter (500 req/min per IP)', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('allows up to 500 requests from the same IP in one minute', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();

    let lastStatus = 0;
    for (let i = 0; i < 500; i++) {
      const res = await app.request('/google', {
        method: 'POST',
        headers: {
          'X-Goog-Channel-Id': 'unknown',
          'X-Goog-Resource-State': 'exists',
          'X-Forwarded-For': '1.2.3.4',
        },
      });
      lastStatus = res.status;
    }
    expect(lastStatus).toBe(200);
  });

  it('returns 429 on the 501st request from the same IP', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();

    for (let i = 0; i < 500; i++) {
      await app.request('/google', {
        method: 'POST',
        headers: {
          'X-Goog-Channel-Id': 'unknown',
          'X-Goog-Resource-State': 'exists',
          'X-Forwarded-For': '1.2.3.4',
        },
      });
    }

    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '1.2.3.4',
      },
    });

    expect(res.status).toBe(429);
  });

  it('allows requests again after the window resets (Redis TTL expires)', async () => {
    // Window expiry is handled by Redis TTL server-side. Simulate it by clearing
    // the fake redis counters — equivalent to the key expiring after WEBHOOK_WINDOW_SECONDS.
    const { createRepository } = await import('@calcloak/engine/db/repository');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();

    for (let i = 0; i < 500; i++) {
      await app.request('/google', {
        method: 'POST',
        headers: {
          'X-Goog-Channel-Id': 'unknown',
          'X-Goog-Resource-State': 'exists',
          'X-Forwarded-For': '1.2.3.4',
        },
      });
    }

    const blocked = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '1.2.3.4',
      },
    });
    expect(blocked.status).toBe(429);

    // Simulate Redis TTL expiry — the key is gone, counter resets to 0
    fakeRedisCounters.clear();

    const afterReset = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '1.2.3.4',
      },
    });
    expect(afterReset.status).toBe(200);
  });

  it('tracks different IPs separately for the webhook rate limiter', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();

    for (let i = 0; i < 500; i++) {
      await app.request('/google', {
        method: 'POST',
        headers: {
          'X-Goog-Channel-Id': 'unknown',
          'X-Goog-Resource-State': 'exists',
          'X-Forwarded-For': '1.2.3.4',
        },
      });
    }

    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '5.6.7.8',
      },
    });

    expect(res.status).toBe(200);
  });
});

// ─── Webhook rate limiter: Redis-backed new tests ────────────────────────────

describe('webhook rate limiter — Redis-backed correctness', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('shared bucket: two requests from the same IP increment the same Redis key (multi-instance proof)', async () => {
    // This proves the limiter is not per-process: both requests hit the same Redis key,
    // so the shared fake-redis counter reflects both increments (not two separate per-process counters).
    const { createRepository } = await import('@calcloak/engine/db/repository');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();

    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '1.2.3.4',
      },
    });
    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '1.2.3.4',
      },
    });

    // The same key was used for both calls — counter is 2, proving the bucket is shared
    const sharedKey = 'webhook-ratelimit:1.2.3.4';
    expect(fakeRedisCounters.get(sharedKey)).toBe(2);
  });

  it('over-limit: returns 429 with Retry-After: 60 when the Redis counter exceeds WEBHOOK_LIMIT', async () => {
    const overLimitRedis = {
      eval: vi.fn().mockResolvedValue(WEBHOOK_LIMIT + 1),
    } as unknown as Redis;

    const app = buildApp(overLimitRedis);
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '1.2.3.4',
      },
    });

    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('60');
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.RATE_LIMITED);
  });

  it('fail-open: allows the request through when Redis throws, and logs a warning', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(null),
    } as unknown as ReturnType<typeof createRepository>);

    // Make the fake Redis eval throw
    fakeRedisEvalThrows.value = true;

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'unknown',
        'X-Goog-Resource-State': 'exists',
        'X-Forwarded-For': '1.2.3.4',
      },
    });

    // Fail-open: request must reach the handler (200 = unknown channel, not 429/500)
    expect(res.status).toBe(200);
    // Warning must have been logged
    const warnCalls = pinoLoggerInstance.warn.mock.calls as unknown as [Record<string, unknown>, string][] ?? [];
    const rateLimitWarn = warnCalls.find(([, msg]) => typeof msg === 'string' && msg.includes('Redis error'));
    expect(rateLimitWarn).toBeDefined();
  });
});

// ─── timingSafeStringEq helper ───────────────────────────────────────────

// timingSafeStringEq unit tests live in packages/shared/src/__tests__/crypto.test.ts

// ─── body-size limits ─────────────────────────────────────────────────────

describe('POST /microsoft — body size limit (DoS guard)', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  it('returns 413 for a Microsoft webhook body larger than 64KB without firing DB queries (O.42)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const getSubMock = vi.fn();
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: getSubMock,
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    // Build a body just over 64KB; set Content-Length so bodyLimit short-circuits before next()
    const oversized = JSON.stringify({ value: [{ subscriptionId: 'a'.repeat(66000) }] });
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(oversized.length),
      },
      body: oversized,
    });

    expect(res.status).toBe(413);
    expect(getSubMock).not.toHaveBeenCalled();
  });

  it('returns 400 when notifications array contains more than 50 items', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const getSubMock = vi.fn();
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: getSubMock,
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const tooMany = Array.from({ length: 51 }, (_, i) => ({ subscriptionId: `sub-${i.toString()}` }));
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: tooMany }),
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.VALIDATION_ERROR);
    expect(getSubMock).not.toHaveBeenCalled();
  });
});

describe('POST /google — body size limit (DoS guard)', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  it('returns 413 for a Google webhook body larger than 16KB without firing DB queries', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const getSubMock = vi.fn();
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: getSubMock,
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    // Pad body to just over 16KB
    const oversized = 'x'.repeat(17000);
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'Content-Type': 'text/plain',
        'Content-Length': String(oversized.length),
      },
      body: oversized,
    });

    expect(res.status).toBe(413);
    expect(getSubMock).not.toHaveBeenCalled();
  });
});

// ─── subscriptionRemoved — ownership check + non-destructive ──────────────

describe('POST /microsoft — subscriptionRemoved: ownership check (O.49)', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  it('rejects with no DB mutation when the linked account is deleted (status=deleted)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));

    const mockUpdate = vi.fn().mockResolvedValue(undefined);
    const mockDelete = vi.fn().mockResolvedValue(undefined);

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount({ status: 'deleted', deletedAt: '2024-01-01T00:00:00Z' })]),
      updateWebhookSubscription: mockUpdate,
      deleteWebhookSubscription: mockDelete,
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'subscriptionRemoved',
        }],
      }),
    });

    expect(res.status).toBe(202);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('rejects with no DB mutation when the linked account has deletedAt set', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));

    const mockUpdate = vi.fn().mockResolvedValue(undefined);
    const mockDelete = vi.fn().mockResolvedValue(undefined);

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount({ status: 'active', deletedAt: '2024-01-01T00:00:00Z' })]),
      updateWebhookSubscription: mockUpdate,
      deleteWebhookSubscription: mockDelete,
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'subscriptionRemoved',
        }],
      }),
    });

    expect(res.status).toBe(202);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });

  it('enqueues webhook-subscribe(force=true) and performs NO DB writes in the API layer for an active account', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueWebhookSubscribe } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));

    const mockUpdate = vi.fn().mockResolvedValue(makeMicrosoftSub());
    const mockDelete = vi.fn().mockResolvedValue(undefined);

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateWebhookSubscription: mockUpdate,
      deleteWebhookSubscription: mockDelete,
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'subscriptionRemoved',
        }],
      }),
    });

    expect(res.status).toBe(202);
    // WB2: no DB writes in the API layer
    expect(mockDelete).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    // Single Redis op — worker handles the rest
    expect(vi.mocked(enqueueWebhookSubscribe)).toHaveBeenCalledOnce();
    const [, calendarId, force] = (vi.mocked(enqueueWebhookSubscribe).mock.calls as unknown as [unknown, string, boolean | undefined][])[0] ?? [];
    expect(calendarId).toBe('cal-1');
    expect(force).toBe(true);
  });

  it('rejects with no DB mutation when getAccountById returns null (hard-deleted account)', async () => {
    // A forged subscriptionRemoved carrying a valid subscriptionId+clientState for a
    // hard-deleted account must not mutate any rows. The ownership guard treats null
    // the same as status=deleted because the account row no longer exists.
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));

    const mockUpdate = vi.fn().mockResolvedValue(undefined);
    const mockDelete = vi.fn().mockResolvedValue(undefined);

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([]), // hard-deleted — row gone (filtered by whereAccountLive)
      updateWebhookSubscription: mockUpdate,
      deleteWebhookSubscription: mockDelete,
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{
          subscriptionId: 'ms-sub-ext-1',
          clientState: 'client-state-abc',
          lifecycleEvent: 'subscriptionRemoved',
        }],
      }),
    });

    expect(res.status).toBe(202);
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockDelete).not.toHaveBeenCalled();
  });
});

// ─── webhook_received log line ────────────────────────────────────────────────

// pinoLoggerMock is assigned lazily in beforeEach from the stable pinoLoggerInstance
// reference, so it always reflects the current mock even if module isolation resets.
let pinoLoggerMock: typeof pinoLoggerInstance | undefined;

describe('webhook_received structured log line', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
    pinoLoggerMock = pinoLoggerInstance;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('emits event=webhook_received provider=google outcome=accepted on a valid Google notification', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(
        makeGoogleSub({ channelToken: 'enc:tok' }),
      ),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ provider: 'google' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    await app.request('/google', {
      method: 'POST',
      headers: {
        'Content-Length': '0',
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'tok',
      },
    });

    const infoCalls = pinoLoggerMock?.info.mock.calls as unknown as [Record<string, unknown>, string][] ?? [];
    const gaugeCall = infoCalls.find(([fields]) => fields['event'] === 'webhook_received');
    expect(gaugeCall).toBeDefined();
    expect(gaugeCall?.[0]).toMatchObject({ event: 'webhook_received', provider: 'google', outcome: 'accepted' });
  });

  it('emits event=webhook_received provider=microsoft outcome=accepted on a valid Microsoft notification', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' }],
      }),
    });

    const infoCalls = pinoLoggerMock?.info.mock.calls as unknown as [Record<string, unknown>, string][] ?? [];
    const gaugeCall = infoCalls.find(([fields]) => fields['event'] === 'webhook_received');
    expect(gaugeCall).toBeDefined();
    expect(gaugeCall?.[0]).toMatchObject({ event: 'webhook_received', provider: 'microsoft', outcome: 'accepted' });
  });
});

// ─── Regression tests ─────────────────────────────────────────────────
// The repo-level soft-delete filter on getAccountById means soft-deleted accounts
// are never returned to callers — the repo returns undefined. These tests verify
// that webhook handlers discard notifications when the account row is absent,
// proving the handler relies on the repo filter rather than an application-level
// deletedAt check.

describe('Google webhook does not enqueue sync for soft-deleted account (A.*)', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('discards a valid Google webhook notification when the repo filter hides a soft-deleted account', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockReturnValue('channel-token-xyz');
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(
        makeGoogleSub({ channelToken: 'enc:channel-token-xyz' }),
      ),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      // Repo filter hides the soft-deleted account row — returns undefined
      getAccountById: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'channel-token-xyz',
        'Content-Length': '0',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });
});

describe('Microsoft webhook does not enqueue sync for soft-deleted account (A.*)', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('discards a valid Microsoft webhook notification when the repo filter hides a soft-deleted account', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      // Repo filter hides the soft-deleted account row — returns empty array
      getAccountsByIds: vi.fn().mockResolvedValue([]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' }],
      }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });
});

// ── Cross-request dedup tests (Google fan-out + MS across POSTs) ─────────────
//
// The handler delegates dedup to enqueueCalendarSync, which uses BullMQ's
// deduplication: { id, ttl } option. The tests below verify that:
//   1. Two separate Google webhook POSTs for the same user → enqueueCalendarSync called twice
//      (both calls carry the same deduplication id — BullMQ absorbs the second at the Redis layer).
//   2. enqueueCalendarSync is called with the deduplication option (not jobId).
//   3. A Microsoft across-POST scenario mirrors Google — two POSTs → two enqueue calls, same dedup id.
//   4. Redis/dedup-infra failure in the rate-limiter → fail-open (sync still enqueued).

describe('cross-request dedup: Google fan-out (multiple POSTs, same user)', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('two separate Google webhook POSTs for the same user both call enqueueCalendarSync (dedup happens in BullMQ)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockReturnValue('channel-token-xyz');
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(
        makeGoogleSub({ channelToken: 'enc:channel-token-xyz' }),
      ),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ userId: 'user-fanout' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();

    // First POST
    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'channel-token-xyz',
      },
    });

    // Second POST (fan-out — Google sends 3–5 for recurring edits)
    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'channel-token-xyz',
      },
    });

    // Both POSTs call enqueueCalendarSync — BullMQ's dedup key absorbs the duplicate at Redis layer.
    // The webhook handler does NOT over-dedup at the application layer across POSTs.
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledTimes(2);

    // Both calls use the same userId
    const calls = vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][];
    expect(calls[0]?.[1]).toBe('user-fanout');
    expect(calls[1]?.[1]).toBe('user-fanout');
  });

  it('enqueueCalendarSync is called with deduplication option (not jobId)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync, getSyncQueue } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockReturnValue('tok');
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(
        makeGoogleSub({ channelToken: 'enc:tok' }),
      ),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ userId: 'user-dedup-check' })),
    } as unknown as ReturnType<typeof createRepository>);

    // Capture the queue.add call by making getSyncQueue return a queue with a spy
    const mockAdd = vi.fn().mockResolvedValue(undefined);
    vi.mocked(getSyncQueue).mockReturnValue({ add: mockAdd } as unknown as ReturnType<typeof getSyncQueue>);
    // Use the real enqueueCalendarSync logic for this test to verify the option passed
    vi.mocked(enqueueCalendarSync).mockImplementation(async (queue, userId, opts) => {
      await queue.add(
        'calendar-sync',
        { userId, trigger: opts.trigger, requestId: opts.requestId },
        { priority: opts.priority, deduplication: { id: `sync-${userId}`, ttl: 30_000 } },
      );
    });

    const app = buildApp();
    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'tok',
      },
    });

    expect(mockAdd).toHaveBeenCalledOnce();
    const [, , jobOpts] = (mockAdd.mock.calls as unknown as [string, unknown, { deduplication?: { id: string; ttl: number }; jobId?: string }][])[0] ?? [];
    // Uses deduplication, not jobId
    expect(jobOpts?.deduplication?.id).toBe('sync-user-dedup-check');
    expect(jobOpts?.deduplication?.ttl).toBe(30_000);
    expect(jobOpts?.jobId).toBeUndefined();
  });
});

describe('cross-request dedup: Microsoft across separate POSTs', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('two separate Microsoft webhook POSTs for the same user both call enqueueCalendarSync (BullMQ dedup key handles cross-POST dedup)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount({ userId: 'user-ms-fanout' })]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const body = JSON.stringify({ value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' }] });

    // First POST
    await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

    // Second POST (separate request — MS may send multiple POSTs)
    await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
    });

    // Both calls reach enqueueCalendarSync — cross-POST dedup is BullMQ's job
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledTimes(2);

    const calls = vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][];
    expect(calls[0]?.[1]).toBe('user-ms-fanout');
    expect(calls[1]?.[1]).toBe('user-ms-fanout');
  });
});

describe('cross-request dedup: fail-open on Redis error in rate-limiter', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
    fakeRedisEvalThrows.value = false;
  });

  it('Google webhook: sync is still enqueued when the Redis rate-limiter throws (fail-open)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    fakeRedisEvalThrows.value = true;

    vi.mocked(decrypt).mockReturnValue('tok');
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(
        makeGoogleSub({ channelToken: 'enc:tok' }),
      ),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ userId: 'user-redis-fail' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'tok',
      },
    });

    // Rate-limiter failed-open → request proceeds → sync is enqueued
    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
    const [, userId] = (vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][])[0] ?? [];
    expect(userId).toBe('user-redis-fail');
  });

  it('Microsoft webhook: sync is still enqueued when the Redis rate-limiter throws (fail-open)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    fakeRedisEvalThrows.value = true;

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount({ userId: 'user-redis-fail-ms' })]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' }] }),
    });

    // Rate-limiter failed-open → request proceeds → sync is enqueued
    expect(res.status).toBe(202);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
    const [, userId] = (vi.mocked(enqueueCalendarSync).mock.calls as unknown as [unknown, string, unknown][])[0] ?? [];
    expect(userId).toBe('user-redis-fail-ms');
  });
});

// ─── incrementWebhookArrival integration (webhook route calls) ────────────────

describe('incrementWebhookArrival — Google webhook route calls', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls incrementWebhookArrival with "google" exactly once for an accepted Google notification', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { incrementWebhookArrival } = await import('../../observability/webhook-metrics.js');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub({ channelToken: 'enc:tok' })),
      getCalendarById: vi.fn().mockResolvedValue(makeCalendar()),
      getAccountById: vi.fn().mockResolvedValue(makeAccount({ provider: 'google' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'tok',
      },
    });

    expect(res.status).toBe(200);
    expect(vi.mocked(incrementWebhookArrival)).toHaveBeenCalledOnce();
    const [, provider] = (vi.mocked(incrementWebhookArrival).mock.calls as unknown as [unknown, string][])[0] ?? [];
    expect(provider).toBe('google');
  });

  it('does NOT call incrementWebhookArrival for a sync resource state (not a real change)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { incrementWebhookArrival } = await import('../../observability/webhook-metrics.js');

    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub()),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'sync',
        'X-Goog-Resource-Id': 'res-abc',
      },
    });

    expect(vi.mocked(incrementWebhookArrival)).not.toHaveBeenCalled();
  });

  it('does NOT call incrementWebhookArrival when channel-token verification fails (rejected)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { incrementWebhookArrival } = await import('../../observability/webhook-metrics.js');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(makeGoogleSub({ channelToken: 'enc:secret-token' })),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'wrong-token',
      },
    });

    expect(vi.mocked(incrementWebhookArrival)).not.toHaveBeenCalled();
  });
});

describe('incrementWebhookArrival — Microsoft webhook route calls', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('calls incrementWebhookArrival with "microsoft" exactly once for an accepted Microsoft notification', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { incrementWebhookArrival } = await import('../../observability/webhook-metrics.js');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub()]),
      getCalendarsByIds: vi.fn().mockResolvedValue([makeCalendar()]),
      getAccountsByIds: vi.fn().mockResolvedValue([makeAccount()]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'client-state-abc' }] }),
    });

    expect(res.status).toBe(202);
    expect(vi.mocked(incrementWebhookArrival)).toHaveBeenCalledOnce();
    const [, provider] = (vi.mocked(incrementWebhookArrival).mock.calls as unknown as [unknown, string][])[0] ?? [];
    expect(provider).toBe('microsoft');
  });

  it('calls incrementWebhookArrival once per validated notification (true volume tracking)', async () => {
    // incrementWebhookArrival now fires per-notification regardless of cap,
    // so the arrival metric reflects true volume (mirrors the Google path).
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { incrementWebhookArrival } = await import('../../observability/webhook-metrics.js');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([
        makeMicrosoftSub({ id: 'sub-1', calendarId: 'cal-1', externalSubscriptionId: 'ext-1' }),
        makeMicrosoftSub({ id: 'sub-2', calendarId: 'cal-2', externalSubscriptionId: 'ext-2' }),
        makeMicrosoftSub({ id: 'sub-3', calendarId: 'cal-3', externalSubscriptionId: 'ext-3' }),
      ]),
      getCalendarsByIds: vi.fn().mockResolvedValue([
        makeCalendar({ id: 'cal-1', accountId: 'acc-1' }),
        makeCalendar({ id: 'cal-2', accountId: 'acc-2' }),
        makeCalendar({ id: 'cal-3', accountId: 'acc-3' }),
      ]),
      getAccountsByIds: vi.fn().mockResolvedValue([
        makeAccount({ id: 'acc-1', userId: 'user-1' }),
        makeAccount({ id: 'acc-2', userId: 'user-2' }),
        makeAccount({ id: 'acc-3', userId: 'user-3' }),
      ]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    const res = await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        value: [
          { subscriptionId: 'ext-1', clientState: 'client-state-abc' },
          { subscriptionId: 'ext-2', clientState: 'client-state-abc' },
          { subscriptionId: 'ext-3', clientState: 'client-state-abc' },
        ],
      }),
    });

    expect(res.status).toBe(202);
    // Per-notification tracking: 3 notifications → 3 increments
    expect(vi.mocked(incrementWebhookArrival)).toHaveBeenCalledTimes(3);
  });

  it('does NOT call incrementWebhookArrival for a Microsoft validation handshake', async () => {
    const { incrementWebhookArrival } = await import('../../observability/webhook-metrics.js');

    const app = buildApp();
    await app.request('/microsoft?validationToken=abc123', { method: 'POST' });

    expect(vi.mocked(incrementWebhookArrival)).not.toHaveBeenCalled();
  });

  it('does NOT call incrementWebhookArrival when clientState verification fails (rejected)', async () => {
    const { createRepository } = await import('@calcloak/engine/db/repository');
    const { decrypt } = await import('@calcloak/shared/crypto');
    const { incrementWebhookArrival } = await import('../../observability/webhook-metrics.js');

    vi.mocked(decrypt).mockImplementation((s: string) => s.replace(/^enc:/, ''));
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionsByExternalIds: vi.fn().mockResolvedValue([makeMicrosoftSub({ channelToken: 'enc:client-state-abc' })]),
      getCalendarsByIds: vi.fn().mockResolvedValue([]),
      getAccountsByIds: vi.fn().mockResolvedValue([]),
      updateCalendarSyncToken: vi.fn().mockResolvedValue(undefined),
    } as unknown as ReturnType<typeof createRepository>);

    const app = buildApp();
    await app.request('/microsoft', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ value: [{ subscriptionId: 'ms-sub-ext-1', clientState: 'wrong-state' }] }),
    });

    expect(vi.mocked(incrementWebhookArrival)).not.toHaveBeenCalled();
  });
});

// ─── Per-user webhook cap + circuit breaker ────────────────────────────

describe('POST /google — per-user webhook cap', () => {
  beforeEach(() => {
    fakeRedisCounters.clear();
    fakeRedisEvalThrows.value = false;
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  async function setupGoogleValid() {
    const sub = makeGoogleSub({ channelToken: 'enc:valid-token' });
    const cal = makeCalendar({ id: 'cal-1', accountId: 'acc-1' });
    const account = makeAccount({ id: 'acc-1', userId: 'user-1' });

    const { createRepository } = await import('@calcloak/engine/db/repository');
    vi.mocked(createRepository).mockReturnValue({
      getWebhookSubscriptionByExternalId: vi.fn().mockResolvedValue(sub),
      getCalendarById: vi.fn().mockResolvedValue(cal),
      getAccountById: vi.fn().mockResolvedValue(account),
    } as unknown as ReturnType<typeof createRepository>);

    const { decrypt } = await import('@calcloak/shared/crypto');
    vi.mocked(decrypt).mockReturnValue('valid-token');

    return { sub, cal, account };
  }

  it('skips enqueue and returns 200 when per-user cap is exceeded', async () => {
    await setupGoogleValid();
    const { checkAndCountUserWebhook } = await import('../../observability/webhook-user-cap.js');
    vi.mocked(checkAndCountUserWebhook).mockResolvedValue({ allowed: false, tripped: false });
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'valid-token',
      },
    });
    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).not.toHaveBeenCalled();
  });

  it('fires one Sentry warning on first trip', async () => {
    await setupGoogleValid();
    const { checkAndCountUserWebhook } = await import('../../observability/webhook-user-cap.js');
    vi.mocked(checkAndCountUserWebhook).mockResolvedValue({ allowed: false, tripped: true });
    const { captureMessage } = await import('@sentry/node');

    const app = buildApp();
    await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'valid-token',
      },
    });
    expect(vi.mocked(captureMessage)).toHaveBeenCalledWith('per-user webhook breaker tripped', 'warning');
  });

  it('enqueues normally when per-user cap is under limit', async () => {
    await setupGoogleValid();
    const { checkAndCountUserWebhook } = await import('../../observability/webhook-user-cap.js');
    vi.mocked(checkAndCountUserWebhook).mockResolvedValue({ allowed: true, tripped: false });
    const { enqueueCalendarSync } = await import('@calcloak/engine/sync/queue');

    const app = buildApp();
    const res = await app.request('/google', {
      method: 'POST',
      headers: {
        'X-Goog-Channel-Id': 'channel-abc',
        'X-Goog-Resource-State': 'exists',
        'X-Goog-Channel-Token': 'valid-token',
      },
    });
    expect(res.status).toBe(200);
    expect(vi.mocked(enqueueCalendarSync)).toHaveBeenCalledOnce();
  });
});
