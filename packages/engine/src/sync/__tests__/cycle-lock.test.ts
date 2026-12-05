import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { createMockCalendarProvider } from '../../providers/__mocks__/calendar.js';
import { runSyncCycle, runWindowRefreshCycle, runSubscribedSyncCycle } from '../scheduler.js';
import { createTestMapping, createTestSetup } from './helpers.js';
import type { Redis } from 'ioredis';

vi.mock('../engine.js', () => ({
  runSyncMapping: vi.fn().mockResolvedValue({
    created: 0,
    updated: 0,
    deleted: 0,
    skipped: 0,
    errors: 0,
    reused: 0,
    restored: 0,
    reverted: 0,
    forwardResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
    reverseResult: { created: 0, updated: 0, deleted: 0, skipped: 0, errors: 0, reused: 0, restored: 0, reverted: 0 },
  }),
  runInitialSync: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../auth/tokenManager.js', () => ({
  ensureValidToken: vi.fn().mockResolvedValue({ provider: 'google', client: {} }),
  makeTokensRefreshedCallback: vi.fn().mockReturnValue(vi.fn()),
  NeedsReauthError: class NeedsReauthError extends Error {
    constructor(email: string) {
      super(`Account ${email} needs re-authentication`);
      this.name = 'NeedsReauthError';
    }
  },
}));

vi.mock('../../providers/google.js', () => ({
  GoogleCalendarProvider: vi.fn().mockImplementation(() => createMockCalendarProvider()),
}));

vi.mock('../../providers/microsoft.js', () => ({
  MicrosoftCalendarProvider: vi.fn().mockImplementation(() => createMockCalendarProvider()),
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((s: string) => `enc:${s}`),
  decrypt: vi.fn((s: string) => s.replace(/^enc:/, '')),
}));

let mockRepo: ReturnType<typeof createRepository>;

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => mockRepo),
}));

vi.mock('@sentry/node', () => ({
  captureMessage: vi.fn(),
}));

vi.mock('@calcloak/shared/observability/provider-quota', () => ({
  getProviderQuotaCount: vi.fn().mockResolvedValue(0),
  incrementProviderQuota: vi.fn().mockResolvedValue(undefined),
  isQuotaTripped: vi.fn().mockReturnValue(false),
  tryTripQuotaBreaker: vi.fn().mockResolvedValue(false),
}));

// ─── Per-user cycle lock ───────────────────────────────────────────────────────

describe('runSyncCycle — per-user cycle lock', () => {
  beforeEach(() => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('skips the cycle body when redis.set NX returns null (lock held)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { runSyncMapping } = await import('../engine.js');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // First call: lock acquired (returns 'OK'). Second call: lock held (returns null).
    const mockRedis = {
      set: vi.fn()
        .mockResolvedValueOnce('OK')
        .mockResolvedValueOnce(null),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;

    // First call runs normally; second should skip
    await runSyncCycle(userId, null as never, 'poll', mockRedis);
    await runSyncCycle(userId, null as never, 'poll', mockRedis);

    // runSyncMapping should only have been called once (by the first cycle)
    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledTimes(1);
  });

  it('skipped cycle does not touch the repo (getMappingsByUserId not called on skip)', async () => {
    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const getMappingsSpy = vi.spyOn(mockRepo, 'getMappingsByUserId');

    const mockRedis = {
      set: vi.fn().mockResolvedValue(null), // lock always held → always skip
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Redis;

    await runSyncCycle(userId, null as never, 'poll', mockRedis);

    // Skipped before touching the repo
    expect(getMappingsSpy).not.toHaveBeenCalled();
  });

  it('concurrent same-user cycles: only one runs (Promise.all)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { runSyncMapping } = await import('../engine.js');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // First SET call returns token (lock acquired); all subsequent return null (lock held)
    const mockRedis = {
      set: vi.fn()
        .mockResolvedValueOnce('OK')
        .mockResolvedValue(null),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;

    await Promise.all([
      runSyncCycle(userId, null as never, 'poll', mockRedis),
      runSyncCycle(userId, null as never, 'poll', mockRedis),
    ]);

    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledTimes(1);
  });

  it('logs an info message when the cycle is skipped due to the lock', async () => {
    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const mockRedis = {
      set: vi.fn().mockResolvedValue(null), // lock always held
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Redis;

    await runSyncCycle(userId, null as never, 'poll', mockRedis);

    const skipCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('cycle skipped: another cycle holds the lock'),
    );
    expect(skipCall).toBeDefined();
  });

  it('releases the lock (compare-and-del eval) after the cycle body throws', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { runSyncMapping } = await import('../engine.js');
    vi.mocked(runSyncMapping).mockRejectedValueOnce(new Error('boom'));

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const evalMock = vi.fn().mockResolvedValue(1);
    const mockRedis = {
      set: vi.fn().mockResolvedValue('OK'),
      eval: evalMock,
    } as unknown as Redis;

    // Cycle body throws on runSyncMapping (mapping-level error is caught internally, so cycle resolves)
    await runSyncCycle(userId, null as never, 'poll', mockRedis);

    // The finally block must have called eval to release the lock
    expect(evalMock).toHaveBeenCalledTimes(1);
    const evalArgs = (evalMock.mock.calls as unknown as [string, number, string, string][])[0];
    // Verify it's the CAS script with key and token
    expect(evalArgs?.[1]).toBe(1); // numkeys
    expect(typeof evalArgs?.[2]).toBe('string'); // lockKey
    expect(typeof evalArgs?.[3]).toBe('string'); // lockToken
  });

  it('releases the lock in finally even when the cycle completes normally', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const evalMock = vi.fn().mockResolvedValue(1);
    const mockRedis = {
      set: vi.fn().mockResolvedValue('OK'),
      eval: evalMock,
    } as unknown as Redis;

    await runSyncCycle(userId, null as never, 'poll', mockRedis);

    expect(evalMock).toHaveBeenCalledTimes(1);
  });

  it('two different users both proceed when running concurrently (locks are independent)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { runSyncMapping } = await import('../engine.js');

    const USER_A = 'user-a';
    const USER_B = 'user-b';

    // Create accounts + mappings for both users
    const accountA = await mockRepo.upsertAccount({
      provider: 'google', email: 'a@example.com', accessToken: 'enc-a', refreshToken: 'enc-ra',
      tokenExpiry: 1700000000, userId: USER_A, providerAccountId: 'oid-a', providerTenantId: '',
    });
    const srcA = await mockRepo.upsertCalendar({ accountId: accountA.id, externalId: 'src-a', name: 'Src A' });
    const dstA = await mockRepo.upsertCalendar({ accountId: accountA.id, externalId: 'dst-a', name: 'Dst A' });
    await mockRepo.updateCalendarSyncToken(srcA.id, 'tok-a');
    await mockRepo.upsertSyncMapping(srcA.id, dstA.id);

    const accountB = await mockRepo.upsertAccount({
      provider: 'google', email: 'b@example.com', accessToken: 'enc-b', refreshToken: 'enc-rb',
      tokenExpiry: 1700000000, userId: USER_B, providerAccountId: 'oid-b', providerTenantId: '',
    });
    const srcB = await mockRepo.upsertCalendar({ accountId: accountB.id, externalId: 'src-b', name: 'Src B' });
    const dstB = await mockRepo.upsertCalendar({ accountId: accountB.id, externalId: 'dst-b', name: 'Dst B' });
    await mockRepo.updateCalendarSyncToken(srcB.id, 'tok-b');
    await mockRepo.upsertSyncMapping(srcB.id, dstB.id);

    // Both users get the lock (set returns 'OK' for each key)
    const mockRedis = {
      set: vi.fn().mockResolvedValue('OK'),
      eval: vi.fn().mockResolvedValue(1),
    } as unknown as Redis;

    await Promise.all([
      runSyncCycle(USER_A, null as never, 'poll', mockRedis),
      runSyncCycle(USER_B, null as never, 'poll', mockRedis),
    ]);

    // Both users' mappings should have been synced
    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledTimes(2);
  });

  it('proceeds without the lock (fail-open) and logs an error when redis=null', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const { runSyncMapping } = await import('../engine.js');

    const loggerModule = await import('../../lib/logger.js');
    const errorSpy = vi.spyOn(loggerModule.default, 'error');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    // redis=null → fail-open
    await runSyncCycle(userId, null as never, 'poll', null);

    // Cycle must still run
    expect(vi.mocked(runSyncMapping)).toHaveBeenCalledTimes(1);

    // An error must be logged
    const errorCall = errorSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('sync cycle lock unavailable'),
    );
    expect(errorCall).toBeDefined();
  });

  it('does not release a foreign lock (compare-and-del uses the acquired token)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: {} as never });

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    let capturedSetValue: string | undefined;
    const evalMock = vi.fn().mockResolvedValue(1);
    const mockRedis = {
      set: vi.fn((_key: string, value: string) => {
        capturedSetValue = value;
        return Promise.resolve('OK');
      }),
      eval: evalMock,
    } as unknown as Redis;

    await runSyncCycle(userId, null as never, 'poll', mockRedis);

    expect(capturedSetValue).toBeDefined();
    // The value passed to eval (ARGV[1]) must be the same token that was set
    const evalArgs = (evalMock.mock.calls as unknown as [string, number, string, string][])[0];
    expect(evalArgs?.[3]).toBe(capturedSetValue);
  });
});

// ─── window-refresh lock ───────────────────────────────────────────────────────

describe('runWindowRefreshCycle — per-user cycle lock', () => {
  beforeEach(() => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('skips when the lock is held (set NX returns null)', async () => {
    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const getMappingsSpy = vi.spyOn(mockRepo, 'getMappingsByUserId');

    const mockRedis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Redis;

    await runWindowRefreshCycle(userId, null as never, mockRedis);

    // Must skip before touching the repo
    expect(getMappingsSpy).not.toHaveBeenCalled();
  });

  it('logs info when the cycle is skipped due to the lock', async () => {
    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const mockRedis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Redis;

    await runWindowRefreshCycle(userId, null as never, mockRedis);

    const skipCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('cycle skipped: another cycle holds the lock'),
    );
    expect(skipCall).toBeDefined();
  });
});

// ─── subscribed-sync lock ──────────────────────────────────────────────────────

describe('runSubscribedSyncCycle — per-user cycle lock', () => {
  beforeEach(() => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('skips when the lock is held (set NX returns null)', async () => {
    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const getMappingsSpy = vi.spyOn(mockRepo, 'getMappingsByUserId');

    const mockRedis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Redis;

    await runSubscribedSyncCycle(userId, null as never, mockRedis);

    // Must skip before touching the repo
    expect(getMappingsSpy).not.toHaveBeenCalled();
  });

  it('logs info when the cycle is skipped due to the lock', async () => {
    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const userId = (await mockRepo.getAccountById(mapping.sourceCalendar.accountId))!.userId;

    const mockRedis = {
      set: vi.fn().mockResolvedValue(null),
      eval: vi.fn().mockResolvedValue(0),
    } as unknown as Redis;

    await runSubscribedSyncCycle(userId, null as never, mockRedis);

    const skipCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('cycle skipped: another cycle holds the lock'),
    );
    expect(skipCall).toBeDefined();
  });
});
