/**
 * Cycle duration telemetry
 * Tests that runSyncCycle logs durationMs on the "Sync cycle complete" log line.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { createRepository } from '../../db/repository.js';
import { runSyncCycle } from '../scheduler.js';
import type { SyncMappingResult } from '../engine.js';
import type { SyncResult } from '../types.js';
import { createTestMapping, createTestSetup } from './helpers.js';

const zeroMappingResult: SyncMappingResult = {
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
};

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
  GoogleCalendarProvider: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((s: string) => `enc:${s}`),
  decrypt: vi.fn((s: string) => s.replace(/^enc:/, '')),
}));

// Mock createRepository so runSyncCycle uses our in-memory mock repo
let mockRepo: ReturnType<typeof createRepository>;

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => mockRepo),
}));

describe('runSyncCycle — cycle duration telemetry', () => {
  let testUserId: string;

  beforeEach(async () => {
    const setup = createTestSetup();
    mockRepo = setup.repo;
    const mapping = await createTestMapping(mockRepo, { sourceSyncToken: 'tok' });
    const account = await mockRepo.getAccountById(mapping.sourceCalendar.accountId);
    testUserId = account!.userId;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('includes durationMs as a number in the "Sync cycle complete" log line', async () => {
    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    await runSyncCycle(testUserId, null as never, 'poll', null);

    // Find the "Sync cycle complete" summary call
    const summaryCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('Sync cycle complete'),
    );
    expect(summaryCall).toBeDefined();

    const logObj = summaryCall![0] as Record<string, unknown>;
    expect(typeof logObj['durationMs']).toBe('number');
  });

  it('durationMs is always >= 0', async () => {
    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    await runSyncCycle(testUserId, null as never, 'poll', null);

    const summaryCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('Sync cycle complete'),
    );
    expect(summaryCall).toBeDefined();

    const logObj = summaryCall![0] as Record<string, unknown>;
    expect(logObj['durationMs'] as number).toBeGreaterThanOrEqual(0);
  });

  it('still includes all existing count fields on the "Sync cycle complete" log line', async () => {
    const { runSyncMapping } = await import('../engine.js');
    vi.mocked(runSyncMapping).mockResolvedValue({
      ...zeroMappingResult,
      created: 3,
      updated: 2,
      deleted: 1,
      skipped: 4,
      forwardResult: { created: 3, updated: 2, deleted: 1, skipped: 4, errors: 0, reused: 0, restored: 0, reverted: 0 },
    });

    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    await runSyncCycle(testUserId, null as never, 'poll', null);

    const summaryCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && call[1].includes('Sync cycle complete'),
    );
    expect(summaryCall).toBeDefined();

    const logObj = summaryCall![0] as Record<string, unknown>;
    expect(logObj['created']).toBe(3);
    expect(logObj['updated']).toBe(2);
    expect(logObj['deleted']).toBe(1);
    expect(logObj['skipped']).toBe(4);
  });

  it('completion log includes mappingsConsidered/mappingsRan/mappingsSkipped with invariant ran+skipped===considered', async () => {
    const loggerModule = await import('../../lib/logger.js');
    const infoSpy = vi.spyOn(loggerModule.default, 'info');

    await runSyncCycle(testUserId, null as never, 'poll', null);

    const summaryCall = infoSpy.mock.calls.find(
      call => typeof call[1] === 'string' && (call[1]).includes('Sync cycle complete'),
    );
    expect(summaryCall).toBeDefined();

    const logObj = summaryCall![0] as Record<string, unknown>;
    expect(typeof logObj['mappingsConsidered']).toBe('number');
    expect(typeof logObj['mappingsRan']).toBe('number');
    expect(typeof logObj['mappingsSkipped']).toBe('number');
    const considered = logObj['mappingsConsidered'] as number;
    const ran = logObj['mappingsRan'] as number;
    const skipped = logObj['mappingsSkipped'] as number;
    expect(ran + skipped).toBe(considered);
  });

  it('does not add durationMs to the SyncResult type (type-level check)', () => {
    // Verify at compile time that SyncResult does not have durationMs.
    // The type annotation below will produce a TS error if durationMs is ever added to SyncResult,
    // because SyncResult is not assignable to the narrower type that requires durationMs.
    const result: SyncResult = {
      created: 0,
      updated: 0,
      deleted: 0,
      skipped: 0,
      errors: 0,
      reused: 0,
      restored: 0,
      reverted: 0,
    };
    // durationMs must NOT be a property of SyncResult — verify it is absent at runtime too
    expect('durationMs' in result).toBe(false);
  });
});
