import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockCountAccountsNeedingReauth = vi.fn().mockResolvedValue(0);

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => ({
    countAccountsNeedingReauth: mockCountAccountsNeedingReauth,
  })),
}));

vi.mock('../../db/index.js', () => ({ db: {} }));

vi.mock('../../lib/logger.js', () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

import { createRepository } from '../../db/repository.js';
import logger from '../../lib/logger.js';
import { emitNeedsReauthGauge } from '../gauge.js';
import { createTestSetup } from './helpers.js';

describe('emitNeedsReauthGauge', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('queries countAccountsNeedingReauth and emits a gauge log line with the count', async () => {
    mockCountAccountsNeedingReauth.mockResolvedValueOnce(3);

    await emitNeedsReauthGauge({} as never);

    expect(mockCountAccountsNeedingReauth).toHaveBeenCalledOnce();

    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const gaugeCall = infoCalls.find(([fields]) => fields['event'] === 'gauge_needs_reauth');
    expect(gaugeCall).toBeDefined();
    expect(gaugeCall?.[0]).toMatchObject({ event: 'gauge_needs_reauth', count: 3 });
  });

  it('emits count=0 when no accounts need reauth', async () => {
    mockCountAccountsNeedingReauth.mockResolvedValueOnce(0);

    await emitNeedsReauthGauge({} as never);

    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const gaugeCall = infoCalls.find(([fields]) => fields['event'] === 'gauge_needs_reauth');
    expect(gaugeCall).toBeDefined();
    expect(gaugeCall?.[0]).toMatchObject({ event: 'gauge_needs_reauth', count: 0 });
  });

  it('counts only needs_reauth accounts when mixed statuses are present (exercises status filter)', async () => {
    // Use the in-memory mock repository which implements real filter logic so the
    // status='needs_reauth' filter is actually exercised, not just assumed.
    const { repo } = createTestSetup();

    // Seed 2 needs_reauth + 3 active accounts
    await repo.upsertAccount({
      provider: 'google', email: 'reauth1@example.com',
      accessToken: 'a', refreshToken: 'r', tokenExpiry: 0, userId: 'u1',
      providerAccountId: 'oid-u1',
      providerTenantId: '',
    });
    await repo.upsertAccount({
      provider: 'google', email: 'reauth2@example.com',
      accessToken: 'a', refreshToken: 'r', tokenExpiry: 0, userId: 'u2',
      providerAccountId: 'oid-u2',
      providerTenantId: '',
    });
    await repo.upsertAccount({
      provider: 'google', email: 'active1@example.com',
      accessToken: 'a', refreshToken: 'r', tokenExpiry: 0, userId: 'u3',
      providerAccountId: 'oid-u3',
      providerTenantId: '',
    });
    await repo.upsertAccount({
      provider: 'google', email: 'active2@example.com',
      accessToken: 'a', refreshToken: 'r', tokenExpiry: 0, userId: 'u4',
      providerAccountId: 'oid-u4',
      providerTenantId: '',
    });
    await repo.upsertAccount({
      provider: 'google', email: 'active3@example.com',
      accessToken: 'a', refreshToken: 'r', tokenExpiry: 0, userId: 'u5',
      providerAccountId: 'oid-u5',
      providerTenantId: '',
    });

    // Mark 2 as needs_reauth
    const accounts = await repo.getAllAccounts();
    const reauth1 = accounts.find(a => a.email === 'reauth1@example.com')!;
    const reauth2 = accounts.find(a => a.email === 'reauth2@example.com')!;
    await repo.updateAccountStatus(reauth1.id, 'needs_reauth');
    await repo.updateAccountStatus(reauth2.id, 'needs_reauth');

    // Wire createRepository to return our in-memory repo for this test
    vi.mocked(createRepository).mockReturnValueOnce(repo);

    await emitNeedsReauthGauge({} as never);

    const infoCalls = vi.mocked(logger.info).mock.calls as unknown as [Record<string, unknown>, string][];
    const gaugeCall = infoCalls.find(([fields]) => fields['event'] === 'gauge_needs_reauth');
    expect(gaugeCall).toBeDefined();
    expect(gaugeCall?.[0]).toMatchObject({ event: 'gauge_needs_reauth', count: 2 });
  });
});
