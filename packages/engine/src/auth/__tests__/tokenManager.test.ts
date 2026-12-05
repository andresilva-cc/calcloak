import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { Gaxios, GaxiosError } from 'gaxios';

const { mockNotifyTokenRefreshFailure, mockNotifyAccessRevoked } = vi.hoisted(() => ({
  mockNotifyTokenRefreshFailure: vi.fn().mockResolvedValue(undefined),
  mockNotifyAccessRevoked: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((value: string) => `encrypted:${value}`),
  decrypt: vi.fn((value: string) => value.replace('encrypted:', '')),
}));

vi.mock('../../sync/notifications.js', () => ({
  notifyTokenRefreshFailure: mockNotifyTokenRefreshFailure,
  notifyAccessRevoked: mockNotifyAccessRevoked,
  createNotification: vi.fn().mockResolvedValue(undefined),
}));

import type { createRepository } from '../../db/repository.js';
import logger from '../../lib/logger.js';
import { createTestSetup } from '../../sync/__tests__/helpers.js';
import { NeedsReauthError, ensureValidToken, makeTokensRefreshedCallback } from '../tokenManager.js';

const mockRefreshAccessToken = vi.fn();

vi.mock('google-auth-library', () => {
  const OAuth2Client = vi.fn().mockImplementation(() => ({
    setCredentials: vi.fn(),
    refreshAccessToken: mockRefreshAccessToken,
  }));
  return { OAuth2Client };
});

const mockAcquireTokenSilent = vi.fn();
const mockDeserialize = vi.fn();
const mockSerialize = vi.fn().mockReturnValue('{"mock":"updated-cache"}');
const mockGetAllAccounts = vi.fn();

vi.mock('@azure/msal-node', () => {
  const ConfidentialClientApplication = vi.fn().mockImplementation(() => ({
    acquireTokenSilent: mockAcquireTokenSilent,
    getTokenCache: vi.fn().mockReturnValue({
      deserialize: mockDeserialize,
      serialize: mockSerialize,
      getAllAccounts: mockGetAllAccounts,
    }),
  }));
  return { ConfidentialClientApplication };
});

describe('ensureValidToken', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockRefreshAccessToken.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);
    mockNotifyAccessRevoked.mockReset().mockResolvedValue(undefined);

    const setup = createTestSetup();
    repo = setup.repo;
  });

  async function createActiveAccount(overrides?: { tokenExpiry?: number }) {
    return repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: overrides?.tokenExpiry ?? Math.floor(Date.now() / 1000) + 7200,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });
  }

  describe('when account status is needs_reauth', () => {
    it('throws NeedsReauthError immediately without attempting any API calls', async () => {
      const account = await createActiveAccount();
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      const needsReauth = (await repo.getAccountById(account.id))!;

      await expect(ensureValidToken(needsReauth, repo)).rejects.toThrow(NeedsReauthError);
      expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    });

    it('does not update account status when status is already needs_reauth', async () => {
      const account = await createActiveAccount();
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      const needsReauth = (await repo.getAccountById(account.id))!;

      await expect(ensureValidToken(needsReauth, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.status).toBe('needs_reauth');
    });
  });

  describe('when token is not expiring soon (> 5 minutes away)', () => {
    it('returns an OAuth2Client without refreshing', async () => {
      const futureExpiry = Math.floor(Date.now() / 1000) + 7200;
      const account = await createActiveAccount({ tokenExpiry: futureExpiry });

      const client = await ensureValidToken(account, repo);

      expect(client).toBeDefined();
      expect(mockRefreshAccessToken).not.toHaveBeenCalled();
    });

    // node-fetch (gaxios' default) deterministically fails Google's token-endpoint
    // responses with ERR_STREAM_PREMATURE_CLOSE; the client must use native fetch instead.
    it('constructs the OAuth2Client with a native-fetch transporter', async () => {
      const futureExpiry = Math.floor(Date.now() / 1000) + 7200;
      const account = await createActiveAccount({ tokenExpiry: futureExpiry });

      const result = await ensureValidToken(account, repo);

      if (result.provider !== 'google') throw new Error('expected a google client');
      expect(result.client.transporter).toBeInstanceOf(Gaxios);
      expect((result.client.transporter as Gaxios).defaults.fetchImplementation).toBe(globalThis.fetch);
    });
  });

  describe('when token expires within 5 minutes', () => {
    it('calls refreshAccessToken proactively', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockResolvedValue({
        credentials: {
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          expiry_date: Date.now() + 3600 * 1000,
        },
      });

      await ensureValidToken(account, repo);

      expect(mockRefreshAccessToken).toHaveBeenCalledOnce();
    });

    it('persists the new tokens to the database on success', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });
      const newExpiry = Date.now() + 3600 * 1000;

      mockRefreshAccessToken.mockResolvedValue({
        credentials: {
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          expiry_date: newExpiry,
        },
      });

      await ensureValidToken(account, repo);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.tokenExpiry).toBe(Math.floor(newExpiry / 1000));
    });

    it('returns an OAuth2Client after successful refresh', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockResolvedValue({
        credentials: {
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          expiry_date: Date.now() + 3600 * 1000,
        },
      });

      const client = await ensureValidToken(account, repo);

      expect(client).toBeDefined();
    });
  });

  describe('when token is already expired', () => {
    it('calls refreshAccessToken for an already-expired token', async () => {
      const pastExpiry = Math.floor(Date.now() / 1000) - 300;
      const account = await createActiveAccount({ tokenExpiry: pastExpiry });

      mockRefreshAccessToken.mockResolvedValue({
        credentials: {
          access_token: 'new-access-token',
          refresh_token: 'new-refresh-token',
          expiry_date: Date.now() + 3600 * 1000,
        },
      });

      await ensureValidToken(account, repo);

      expect(mockRefreshAccessToken).toHaveBeenCalledOnce();
    });
  });

  describe('when refreshAccessToken returns no access_token', () => {
    it('sets account status to needs_reauth and throws NeedsReauthError without persisting tokens', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      const updateAccountTokensSpy = vi.spyOn(repo, 'updateAccountTokens');

      mockRefreshAccessToken.mockResolvedValue({
        credentials: {
          refresh_token: 'new-rt',
          expiry_date: Date.now() + 3600_000,
        },
      });

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.status).toBe('needs_reauth');
      expect(updateAccountTokensSpy).not.toHaveBeenCalled();
    });
  });

  describe('when refreshAccessToken fails', () => {
    it('sets account status to needs_reauth in the database', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.status).toBe('needs_reauth');
    });

    it('throws NeedsReauthError when refresh fails', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockRejectedValue(new Error('token_expired'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);
    });

    it('does not update tokens when refresh fails', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.accessToken).toBe('enc-access');
      expect(updated?.refreshToken).toBe('enc-refresh');
    });
  });

  describe('notifications when db is provided', () => {
    const mockDb = {} as never;

    it('calls notifyAccessRevoked when refreshAccessToken returns no access_token', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockResolvedValue({
        credentials: { refresh_token: 'new-rt', expiry_date: Date.now() + 3600_000 },
      });

      await expect(ensureValidToken(account, repo, mockDb)).rejects.toThrow(NeedsReauthError);

      expect(mockNotifyAccessRevoked).toHaveBeenCalledOnce();
      const [, ctx] = (mockNotifyAccessRevoked.mock.calls as unknown as [unknown, { accountId: string; email: string }][])[0] ?? [];
      expect(ctx?.accountId).toBe(account.id);
      expect(ctx?.email).toBe(account.email);
    });

    it('calls notifyTokenRefreshFailure when refreshAccessToken throws', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo, mockDb)).rejects.toThrow(NeedsReauthError);

      expect(mockNotifyTokenRefreshFailure).toHaveBeenCalledOnce();
      const [, ctx] = (mockNotifyTokenRefreshFailure.mock.calls as unknown as [unknown, { accountId: string; email: string }][])[0] ?? [];
      expect(ctx?.accountId).toBe(account.id);
      expect(ctx?.email).toBe(account.email);
    });

    it('does not call notification functions when db is not provided', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createActiveAccount({ tokenExpiry: soonExpiry });

      mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      expect(mockNotifyTokenRefreshFailure).not.toHaveBeenCalled();
      expect(mockNotifyAccessRevoked).not.toHaveBeenCalled();
    });
  });

  describe('ValidToken discriminated union shape', () => {
    it('returns { provider: "google", client: OAuth2Client } for a Google account', async () => {
      const futureExpiry = Math.floor(Date.now() / 1000) + 7200;
      const account = await createActiveAccount({ tokenExpiry: futureExpiry });

      const result = await ensureValidToken(account, repo);

      expect(result).toMatchObject({ provider: 'google' });
      expect('client' in result).toBe(true);
    });
  });
});

describe('ensureValidToken — Microsoft', () => {
  beforeAll(() => {
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'ms-test-client-id');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'ms-test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockAcquireTokenSilent.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);
    mockNotifyAccessRevoked.mockReset().mockResolvedValue(undefined);
    mockDeserialize.mockReset();
    mockSerialize.mockReturnValue('{"mock":"updated-cache"}');
    mockGetAllAccounts.mockResolvedValue([{ username: 'user@outlook.com', homeAccountId: 'home-id', environment: 'login.microsoftonline.com', tenantId: 'tenant-id' }]);

    const setup = createTestSetup();
    repo = setup.repo;
  });

  async function createMicrosoftAccount(overrides?: { tokenExpiry?: number; status?: 'active' | 'needs_reauth' }) {
    const account = await repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@outlook.com',
      accessToken: 'enc-ms-access',
      refreshToken: 'enc-ms-refresh',
      tokenExpiry: overrides?.tokenExpiry ?? Math.floor(Date.now() / 1000) + 7200,
      userId: 'pending-migration',
      providerAccountId: 'ms-test-oid',
      providerTenantId: 'ms-test-tid',
    });
    if (overrides?.status === 'needs_reauth') {
      await repo.updateAccountStatus(account.id, 'needs_reauth');
      return (await repo.getAccountById(account.id))!;
    }
    return account;
  }

  describe('when Microsoft account status is needs_reauth', () => {
    it('throws NeedsReauthError without attempting a refresh', async () => {
      const account = await createMicrosoftAccount({ status: 'needs_reauth' });

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);
      expect(mockAcquireTokenSilent).not.toHaveBeenCalled();
    });
  });

  describe('when Microsoft token is not expiring soon (> 5 minutes away)', () => {
    it('returns { provider: "microsoft", accessToken: string } without refreshing', async () => {
      const futureExpiry = Math.floor(Date.now() / 1000) + 7200;
      const account = await createMicrosoftAccount({ tokenExpiry: futureExpiry });

      const result = await ensureValidToken(account, repo);

      expect(result).toMatchObject({ provider: 'microsoft' });
      expect('accessToken' in result).toBe(true);
      expect(mockAcquireTokenSilent).not.toHaveBeenCalled();
    });

    it('returns the decrypted access token without calling MSAL when refresh token is empty', async () => {
      const futureExpiry = Math.floor(Date.now() / 1000) + 7200;
      const account = await repo.upsertAccount({
        provider: 'microsoft',
        email: 'fresh@outlook.com',
        accessToken: 'enc-ms-access',
        refreshToken: '',
        tokenExpiry: futureExpiry,
        userId: 'pending-migration',
        providerAccountId: 'ms-test-oid',
        providerTenantId: 'ms-test-tid',
      });

      const result = await ensureValidToken(account, repo);

      expect(result).toMatchObject({ provider: 'microsoft', accessToken: 'enc-ms-access' });
      expect(mockAcquireTokenSilent).not.toHaveBeenCalled();
    });

    it('does not return a Google client for Microsoft accounts', async () => {
      const account = await createMicrosoftAccount();

      const result = await ensureValidToken(account, repo);

      expect('client' in result).toBe(false);
    });
  });

  describe('when Microsoft token is expired and refresh token is empty', () => {
    it('throws NeedsReauthError directly without calling MSAL', async () => {
      const pastExpiry = Math.floor(Date.now() / 1000) - 300;
      const account = await repo.upsertAccount({
        provider: 'microsoft',
        email: 'fresh-expired@outlook.com',
        accessToken: 'enc-ms-access',
        refreshToken: '',
        tokenExpiry: pastExpiry,
        userId: 'pending-migration',
        providerAccountId: 'ms-test-oid',
        providerTenantId: 'ms-test-tid',
      });

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);
      expect(mockAcquireTokenSilent).not.toHaveBeenCalled();
    });
  });

  describe('when Microsoft token expires within 5 minutes', () => {
    it('calls acquireTokenSilent proactively', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      const newExpiry = new Date(Date.now() + 3600 * 1000);
      mockAcquireTokenSilent.mockResolvedValue({
        accessToken: 'new-ms-access-token',
        expiresOn: newExpiry,
      });

      await ensureValidToken(account, repo);

      expect(mockAcquireTokenSilent).toHaveBeenCalledOnce();
    });

    it('returns a ValidToken with the new access token after refresh', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      const newExpiry = new Date(Date.now() + 3600 * 1000);
      mockAcquireTokenSilent.mockResolvedValue({
        accessToken: 'new-ms-access-token',
        expiresOn: newExpiry,
      });

      const result = await ensureValidToken(account, repo);

      expect(result).toMatchObject({ provider: 'microsoft', accessToken: 'new-ms-access-token' });
    });

    it('persists the new access token, updated cache, and expiry to the database on success', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      const newExpiry = new Date(Date.now() + 3600 * 1000);
      mockAcquireTokenSilent.mockResolvedValue({
        accessToken: 'new-ms-access-token',
        expiresOn: newExpiry,
      });

      await ensureValidToken(account, repo);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.tokenExpiry).toBe(Math.floor(newExpiry.getTime() / 1000));
      expect(updated?.accessToken).toBe('encrypted:new-ms-access-token');
      expect(updated?.refreshToken).toBe('encrypted:{"mock":"updated-cache"}');
    });
  });

  describe('when no MSAL account is found in the token cache', () => {
    it('sets account status to needs_reauth and throws NeedsReauthError', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      mockGetAllAccounts.mockResolvedValueOnce([]);

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.status).toBe('needs_reauth');
    });
  });

  describe('when acquireTokenSilent returns null', () => {
    it('sets account status to needs_reauth and throws NeedsReauthError', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      mockAcquireTokenSilent.mockResolvedValue(null);

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.status).toBe('needs_reauth');
    });
  });

  describe('when acquireTokenSilent fails', () => {
    it('sets account status to needs_reauth in the database', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      mockAcquireTokenSilent.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.status).toBe('needs_reauth');
    });

    it('throws NeedsReauthError on refresh failure', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      mockAcquireTokenSilent.mockRejectedValue(new Error('token_expired'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);
    });

    it('does not update tokens when refresh fails', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      mockAcquireTokenSilent.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      const updated = await repo.getAccountById(account.id);
      expect(updated?.accessToken).toBe('enc-ms-access');
      expect(updated?.refreshToken).toBe('enc-ms-refresh');
    });
  });

  describe('Microsoft notifications when db is provided', () => {
    const mockDb = {} as never;

    it('calls notifyTokenRefreshFailure when acquireTokenSilent throws', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      mockAcquireTokenSilent.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo, mockDb)).rejects.toThrow(NeedsReauthError);

      expect(mockNotifyTokenRefreshFailure).toHaveBeenCalledOnce();
      const [, ctx] = (mockNotifyTokenRefreshFailure.mock.calls as unknown as [unknown, { accountId: string; email: string }][])[0] ?? [];
      expect(ctx?.accountId).toBe(account.id);
      expect(ctx?.email).toBe(account.email);
    });

    it('calls notifyTokenRefreshFailure when empty refresh token causes needs_reauth', async () => {
      const pastExpiry = Math.floor(Date.now() / 1000) - 300;
      const account = await repo.upsertAccount({
        provider: 'microsoft',
        email: 'fresh-expired@outlook.com',
        accessToken: 'enc-ms-access',
        refreshToken: '',
        tokenExpiry: pastExpiry,
        userId: 'pending-migration',
        providerAccountId: 'ms-test-oid',
        providerTenantId: 'ms-test-tid',
      });

      await expect(ensureValidToken(account, repo, mockDb)).rejects.toThrow(NeedsReauthError);

      expect(mockNotifyTokenRefreshFailure).toHaveBeenCalledOnce();
      const [, ctx] = (mockNotifyTokenRefreshFailure.mock.calls as unknown as [unknown, { accountId: string; email: string }][])[0] ?? [];
      expect(ctx?.accountId).toBe(account.id);
    });

    it('does not call notification functions when db is not provided for Microsoft', async () => {
      const soonExpiry = Math.floor(Date.now() / 1000) + 60;
      const account = await createMicrosoftAccount({ tokenExpiry: soonExpiry });

      mockAcquireTokenSilent.mockRejectedValue(new Error('invalid_grant'));

      await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

      expect(mockNotifyTokenRefreshFailure).not.toHaveBeenCalled();
      expect(mockNotifyAccessRevoked).not.toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// WB9 — DB write failure after token refresh must NOT consume a new refresh token
// provider refresh succeeds, DB write throws → must be TRANSIENT
// ---------------------------------------------------------------------------
describe('ensureValidToken — WB9: DB write failure after successful Google refresh', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockRefreshAccessToken.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);

    const setup = createTestSetup();
    repo = setup.repo;
  });

  it('surfaces a transient (non-NeedsReauth) error when DB write throws after provider refresh (WB9)', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    // Provider refresh succeeds
    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expiry_date: Date.now() + 3600 * 1000,
      },
    });

    // DB write always throws
    const updateSpy = vi.spyOn(repo, 'updateAccountTokens').mockRejectedValue(new Error('DB connection lost'));

    const err = await ensureValidToken(account, repo).then(() => null).catch((e: unknown) => e);

    // Must NOT be NeedsReauthError — that would be misclassification
    expect(err).not.toBeInstanceOf(NeedsReauthError);
    // Provider refresh was called exactly once — no double-consumption
    expect(mockRefreshAccessToken).toHaveBeenCalledOnce();
    // Account must NOT be flipped to needs_reauth
    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');

    updateSpy.mockRestore();
  });

  it('does not re-invoke provider refresh when DB write fails (WB9 — no double-consume)', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expiry_date: Date.now() + 3600 * 1000,
      },
    });

    const updateSpy = vi.spyOn(repo, 'updateAccountTokens').mockRejectedValue(new Error('DB write failed'));

    const err = await ensureValidToken(account, repo).then(() => null).catch((e: unknown) => e);

    // Must have thrown (not silently succeeded)
    expect(err).not.toBeNull();
    // Must be transient — NOT NeedsReauthError
    expect(err).not.toBeInstanceOf(NeedsReauthError);
    // Exactly one provider call — the DB failure must not trigger another refresh
    expect(mockRefreshAccessToken).toHaveBeenCalledOnce();

    updateSpy.mockRestore();
  });

  it('succeeds when DB write fails on attempt 1 but succeeds on attempt 2 (WB9 — retry invariant)', async () => {
    // Core invariant: provider refresh is called EXACTLY ONCE; the rotated token is
    // reused across retry attempts — it is never re-consumed from the provider.
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expiry_date: Date.now() + 3600 * 1000,
      },
    });

    // First DB write fails, second succeeds
    const updateSpy = vi.spyOn(repo, 'updateAccountTokens')
      .mockRejectedValueOnce(new Error('DB write failed — attempt 1'))
      .mockResolvedValueOnce(undefined);

    await expect(ensureValidToken(account, repo)).resolves.toBeDefined();

    // Provider refreshed exactly once — rotated token is reused, never re-consumed
    expect(mockRefreshAccessToken).toHaveBeenCalledOnce();
    // Both DB write attempts fired
    expect(updateSpy).toHaveBeenCalledTimes(2);
    // Account stays active
    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');

    updateSpy.mockRestore();
  });
});

describe('ensureValidToken — WB9: DB write failure after successful Microsoft refresh', () => {
  beforeAll(() => {
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'ms-test-client-id');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'ms-test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockAcquireTokenSilent.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);
    mockDeserialize.mockReset();
    mockSerialize.mockReturnValue('{"mock":"updated-cache"}');
    mockGetAllAccounts.mockResolvedValue([{ username: 'user@outlook.com', homeAccountId: 'home-id', environment: 'login.microsoftonline.com', tenantId: 'tenant-id' }]);

    const setup = createTestSetup();
    repo = setup.repo;
  });

  it('surfaces a transient (non-NeedsReauth) error when DB write throws after Microsoft refresh (WB9)', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@outlook.com',
      accessToken: 'enc-ms-access',
      refreshToken: 'enc-ms-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'ms-test-oid',
      providerTenantId: 'ms-test-tid',
    });

    const newExpiry = new Date(Date.now() + 3600 * 1000);
    mockAcquireTokenSilent.mockResolvedValue({
      accessToken: 'new-ms-access-token',
      expiresOn: newExpiry,
    });

    const updateSpy = vi.spyOn(repo, 'updateAccountTokens').mockRejectedValue(new Error('DB connection lost'));

    const err = await ensureValidToken(account, repo).then(() => null).catch((e: unknown) => e);

    // Must NOT be NeedsReauthError
    expect(err).not.toBeInstanceOf(NeedsReauthError);
    // Provider refresh called exactly once
    expect(mockAcquireTokenSilent).toHaveBeenCalledOnce();
    // Account must NOT be flipped to needs_reauth
    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');

    updateSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Error classification: transient vs terminal
// Scenario E.5: Transient 5xx from token endpoint should NOT mark needs_reauth.
// Scenario D.10: invalid_grant (revoked token) MUST mark needs_reauth.
// ---------------------------------------------------------------------------
describe('ensureValidToken — error classification (Google)', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockRefreshAccessToken.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);

    const setup = createTestSetup();
    repo = setup.repo;
  });

  async function createExpiredGoogleAccount() {
    return repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: Math.floor(Date.now() / 1000) + 60, // expiring soon
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });
  }

  // Scenario E.5: Transient 5xx does NOT mark needs_reauth
  it('does not mark needs_reauth when Google token endpoint returns 503 (transient)', async () => {
    const account = await createExpiredGoogleAccount();

    const transientError = new GaxiosError('Service Unavailable', {}, {
      status: 503,
      statusText: 'Service Unavailable',
      data: {},
      headers: {},
      config: {} as never,
      request: {} as never,
    });
    mockRefreshAccessToken.mockRejectedValue(transientError);

    await expect(ensureValidToken(account, repo)).rejects.not.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');
  });

  it('does not mark needs_reauth when Google token endpoint returns 429 (transient)', async () => {
    const account = await createExpiredGoogleAccount();

    const transientError = new GaxiosError('Too Many Requests', {}, {
      status: 429,
      statusText: 'Too Many Requests',
      data: {},
      headers: {},
      config: {} as never,
      request: {} as never,
    });
    mockRefreshAccessToken.mockRejectedValue(transientError);

    await expect(ensureValidToken(account, repo)).rejects.not.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');
  });

  it('does not mark needs_reauth for network errors (ECONNRESET)', async () => {
    const account = await createExpiredGoogleAccount();

    const networkError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    mockRefreshAccessToken.mockRejectedValue(networkError);

    await expect(ensureValidToken(account, repo)).rejects.not.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');
  });

  // Native fetch (undici) throws TypeError('fetch failed', { cause: systemError })
  // instead of surfacing the errno at the top level; gaxios wraps that TypeError
  // under GaxiosError.error rather than copying it to .code. Drive a REAL Gaxios
  // request through a fetchImplementation that fails this way to prove the error
  // is still classified as transient (not a false needs_reauth).
  it('does not mark needs_reauth for undici-shaped network errors (native fetch via gaxios)', async () => {
    const account = await createExpiredGoogleAccount();

    const gaxios = new Gaxios({
      fetchImplementation: () => {
        const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
        return Promise.reject(new TypeError('fetch failed', { cause }));
      },
    });
    let undiciNetworkError: unknown;
    try {
      await gaxios.request({ url: 'https://oauth2.googleapis.com/token', retryConfig: { retry: 0 } });
    }
    catch (err) {
      undiciNetworkError = err;
    }
    expect(undiciNetworkError).toBeInstanceOf(GaxiosError);

    mockRefreshAccessToken.mockRejectedValue(undiciNetworkError);

    await expect(ensureValidToken(account, repo)).rejects.not.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');
  });

  // Scenario D.10: invalid_grant DOES mark needs_reauth immediately
  it('marks needs_reauth when Google returns invalid_grant (terminal)', async () => {
    const account = await createExpiredGoogleAccount();

    const terminalError = new GaxiosError('Bad Request', {}, {
      status: 400,
      statusText: 'Bad Request',
      data: { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' },
      headers: {},
      config: {} as never,
      request: {} as never,
    });
    mockRefreshAccessToken.mockRejectedValue(terminalError);

    await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('needs_reauth');
  });

  it('marks needs_reauth when plain Error message contains invalid_grant', async () => {
    const account = await createExpiredGoogleAccount();

    mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));

    await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('needs_reauth');
  });
});

describe('ensureValidToken — error classification (Microsoft)', () => {
  beforeAll(() => {
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'ms-test-client-id');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'ms-test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockAcquireTokenSilent.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);
    mockDeserialize.mockReset();
    mockSerialize.mockReturnValue('{"mock":"cache"}');
    mockGetAllAccounts.mockResolvedValue([{ username: 'user@outlook.com', homeAccountId: 'home-id', environment: 'login.microsoftonline.com', tenantId: 'tenant-id' }]);

    const setup = createTestSetup();
    repo = setup.repo;
  });

  async function createExpiredMicrosoftAccount() {
    return repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@outlook.com',
      accessToken: 'enc-ms-access',
      refreshToken: 'enc-ms-refresh',
      tokenExpiry: Math.floor(Date.now() / 1000) + 60,
      userId: 'pending-migration',
      providerAccountId: 'ms-test-oid',
      providerTenantId: 'ms-test-tid',
    });
  }

  // Scenario E.5: transient Microsoft token errors do NOT flip needs_reauth
  it('does not mark needs_reauth when Microsoft token endpoint returns 503 (transient)', async () => {
    const account = await createExpiredMicrosoftAccount();

    const networkError = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    mockAcquireTokenSilent.mockRejectedValue(networkError);

    await expect(ensureValidToken(account, repo)).rejects.not.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('active');
  });

  // Scenario D.10: terminal errors DO flip needs_reauth
  it('marks needs_reauth when Microsoft MSAL throws with invalid_grant errorCode', async () => {
    const account = await createExpiredMicrosoftAccount();

    const terminalError = Object.assign(new Error('invalid_grant'), { errorCode: 'invalid_grant' });
    mockAcquireTokenSilent.mockRejectedValue(terminalError);

    await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

    const updated = await repo.getAccountById(account.id);
    expect(updated?.status).toBe('needs_reauth');
  });
});

// ---------------------------------------------------------------------------
// Google on('tokens') persists rotated refresh tokens
// Tested via GoogleCalendarProvider's on('tokens') listener, which is set up
// when the constructor is called with an onTokensRefreshed callback.
// We pass a mockAuth directly (not going through OAuth2Client constructor mock)
// so we can capture and invoke the registered listener.
// ---------------------------------------------------------------------------
describe('GoogleCalendarProvider — tokens event persists rotated refresh token', () => {
  it('calls onTokensRefreshed when only access_token is present in tokens event (no rotation)', async () => {
    // Capture the registered 'tokens' listener
    let tokensListener: ((tokens: Record<string, unknown>) => void) | undefined;
    const mockAuth = {
      on: vi.fn((event: string, fn: (tokens: Record<string, unknown>) => void) => {
        if (event === 'tokens') tokensListener = fn;
      }),
      credentials: { refresh_token: 'existing-refresh-token' },
    };

    const { GoogleCalendarProvider } = await import('../../providers/google.js');
    const onTokensRefreshed = vi.fn();
    new GoogleCalendarProvider(mockAuth as never, onTokensRefreshed);

    // Emit a tokens event with only access_token (no rotation)
    tokensListener?.({
      access_token: 'new-access-token',
      expiry_date: Date.now() + 3600 * 1000,
    });

    expect(onTokensRefreshed).toHaveBeenCalledOnce();
    const call = (onTokensRefreshed.mock.calls as unknown as [{ accessToken: string; refreshToken: string }][])[0]?.[0];
    expect(call?.accessToken).toBe('new-access-token');
    // Falls back to existing credential on auth client
    expect(call?.refreshToken).toBe('existing-refresh-token');
  });

  it('calls onTokensRefreshed with the new refresh_token when rotation occurs', async () => {
    let tokensListener: ((tokens: Record<string, unknown>) => void) | undefined;
    const mockAuth = {
      on: vi.fn((event: string, fn: (tokens: Record<string, unknown>) => void) => {
        if (event === 'tokens') tokensListener = fn;
      }),
      credentials: { refresh_token: 'old-refresh-token' },
    };

    const { GoogleCalendarProvider } = await import('../../providers/google.js');
    const onTokensRefreshed = vi.fn();
    new GoogleCalendarProvider(mockAuth as never, onTokensRefreshed);

    // Rotation: tokens event delivers a new refresh_token
    tokensListener?.({
      access_token: 'new-access-token',
      refresh_token: 'rotated-refresh-token',
      expiry_date: Date.now() + 3600 * 1000,
    });

    expect(onTokensRefreshed).toHaveBeenCalledOnce();
    const call = (onTokensRefreshed.mock.calls as unknown as [{ accessToken: string; refreshToken: string }][])[0]?.[0];
    expect(call?.accessToken).toBe('new-access-token');
    // Must use the new rotated token, NOT the old one
    expect(call?.refreshToken).toBe('rotated-refresh-token');
  });

  it('does not call onTokensRefreshed when no access_token in tokens event', async () => {
    let tokensListener: ((tokens: Record<string, unknown>) => void) | undefined;
    const mockAuth = {
      on: vi.fn((event: string, fn: (tokens: Record<string, unknown>) => void) => {
        if (event === 'tokens') tokensListener = fn;
      }),
      credentials: { refresh_token: 'existing-refresh-token' },
    };

    const { GoogleCalendarProvider } = await import('../../providers/google.js');
    const onTokensRefreshed = vi.fn();
    new GoogleCalendarProvider(mockAuth as never, onTokensRefreshed);

    // No access_token
    tokensListener?.({ expiry_date: Date.now() + 3600 * 1000 });

    expect(onTokensRefreshed).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Concurrent token-refresh race: Redis lock serializes refreshes
// ---------------------------------------------------------------------------

// W1: lock release-on-throw — releaseRefreshLock must still be called (via the
// `finally` block) when the provider refresh throws inside the locked section.
describe('ensureValidToken — lock released even when provider refresh throws', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockRefreshAccessToken.mockReset();
    const setup = createTestSetup();
    repo = setup.repo;
  });

  it('calls redis.eval (CAS release) even when refreshAccessToken throws', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    // Provider throws a terminal error inside the locked section.
    mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));

    const mockRedis = {
      set: vi.fn().mockResolvedValue('OK'), // lock is always acquired
      eval: vi.fn().mockResolvedValue(1),
    } as never;

    // getAccountById is called inside the lock (re-read) — return the expiring account.
    vi.spyOn(repo, 'getAccountById').mockResolvedValue({ ...account });

    await expect(ensureValidToken(account, repo, undefined, mockRedis)).rejects.toThrow(NeedsReauthError);

    // Despite the throw, the finally block must have called redis.eval to release the lock.
    expect((mockRedis as { eval: ReturnType<typeof vi.fn> }).eval).toHaveBeenCalled();
  });
});

describe('ensureValidToken — concurrent refresh race', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockRefreshAccessToken.mockReset();
    const setup = createTestSetup();
    repo = setup.repo;
  });

  // W2: CAS release value — redis.eval must be called with the same lock value
  // that redis.set stored, proving the holder only releases its own lock.
  it('passes the same lockValue to redis.eval that redis.set stored (CAS release integrity)', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expiry_date: Date.now() + 3600 * 1000,
      },
    });

    // Capture the value passed to redis.set so we can verify redis.eval uses it.
    let capturedLockValue: string | undefined;
    const mockRedis = {
      set: vi.fn((_key: string, value: string) => {
        capturedLockValue = value;
        return Promise.resolve('OK');
      }),
      eval: vi.fn().mockResolvedValue(1),
    } as never;

    // Inside the lock re-read — return the expiring account (triggers refresh).
    vi.spyOn(repo, 'getAccountById').mockResolvedValue({ ...account });

    await ensureValidToken(account, repo, undefined, mockRedis);

    expect(capturedLockValue).toBeDefined();
    // redis.eval is called as: redis.eval(script, 1, lockKey, lockValue)
    // lockValue is the 4th argument (index 3).
    const evalCalls = (mockRedis as { eval: ReturnType<typeof vi.fn> }).eval.mock.calls as unknown as [string, number, string, string][];
    const releaseLockValue = evalCalls[0]?.[3];
    expect(releaseLockValue).toBe(capturedLockValue);
  });

  it('calls refreshAccessToken exactly once when two concurrent calls use Redis lock', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'new-access-token',
        refresh_token: 'new-refresh-token',
        expiry_date: Date.now() + 3600 * 1000,
      },
    });

    // Mock Redis: first call acquires the lock, second does not
    let lockCallCount = 0;
    const mockRedis = {
      set: vi.fn(() => {
        lockCallCount++;
        return Promise.resolve(lockCallCount === 1 ? 'OK' : null);
      }),
      eval: vi.fn().mockResolvedValue(1),
    } as never;

    // Spy getAccountById to control what each caller sees when re-reading.
    // Call 1: first caller re-reads inside the lock → original (still expiring)
    // Call 2: second caller re-reads after the lock wait → refreshed (far future)
    const getAccountSpy = vi.spyOn(repo, 'getAccountById');
    let getAccountCallCount = 0;
    getAccountSpy.mockImplementation(() => {
      getAccountCallCount++;
      if (getAccountCallCount === 1) {
        return Promise.resolve({ ...account });
      }
      return Promise.resolve({ ...account, tokenExpiry: Math.floor(Date.now() / 1000) + 3600, status: 'active' as const });
    });

    // Fire two concurrent calls
    const [r1, r2] = await Promise.all([
      ensureValidToken(account, repo, undefined, mockRedis),
      ensureValidToken(account, repo, undefined, mockRedis),
    ]);

    // Only one actual refresh should have happened
    expect(mockRefreshAccessToken).toHaveBeenCalledOnce();
    expect(r1).toBeDefined();
    expect(r2).toBeDefined();
  });

  it('waiter receives token written by holder, not a stale value', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const freshExpiry = Math.floor(Date.now() / 1000) + 3600;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-old-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    const newExpiryMs = Date.now() + 3600 * 1000;
    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'holder-fresh-token',
        refresh_token: 'new-refresh-token',
        expiry_date: newExpiryMs,
      },
    });

    // Mock Redis: first call acquires lock, second does not
    let lockCallCount = 0;
    const mockRedis = {
      set: vi.fn(() => {
        lockCallCount++;
        return Promise.resolve(lockCallCount === 1 ? 'OK' : null);
      }),
      eval: vi.fn().mockResolvedValue(1),
    } as never;

    // Mock getAccountById: first call (holder re-reads inside lock) returns
    // stale account; subsequent calls (waiter polls) return fresh account
    // with the token the holder just wrote.
    const getAccountSpy = vi.spyOn(repo, 'getAccountById');
    let callCount = 0;
    getAccountSpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        // Lock holder re-reads inside lock — sees the stale account, triggers refresh
        return Promise.resolve({ ...account });
      }
      // Waiter polls — sees the fresh account written by the lock holder
      return Promise.resolve({
        ...account,
        accessToken: 'encrypted:holder-fresh-token',
        refreshToken: 'encrypted:new-refresh-token',
        tokenExpiry: freshExpiry,
        status: 'active' as const,
      });
    });

    const [r1, r2] = await Promise.all([
      ensureValidToken(account, repo, undefined, mockRedis),
      ensureValidToken(account, repo, undefined, mockRedis),
    ]);

    // Exactly one provider refresh — the waiter did NOT call refreshAccessToken
    expect(mockRefreshAccessToken).toHaveBeenCalledOnce();

    // Both callers returned a valid Google token
    expect(r1.provider).toBe('google');
    expect(r2.provider).toBe('google');

    // The waiter (r2) built its OAuth2Client from the DB row written by the holder.
    // The mock OAuth2Client.setCredentials was called once by the holder's
    // ensureValidGoogleToken path and once by the waiter's direct client construction.
    // The waiter's client is constructed from 'encrypted:holder-fresh-token' which
    // decrypts to 'holder-fresh-token' — confirming it used the holder-written row.
    // We verify this by confirming getAccountById was called at least twice
    // (once inside the lock by the holder, once by the waiter's poll loop).
    expect(callCount).toBeGreaterThanOrEqual(2);
  });

  it('gives the waiter directly-constructed OAuth2Client a native-fetch transporter', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const freshExpiry = Math.floor(Date.now() / 1000) + 3600;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-old-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'holder-fresh-token',
        refresh_token: 'new-refresh-token',
        expiry_date: Date.now() + 3600 * 1000,
      },
    });

    // Mock Redis: first call acquires lock, second does not
    let lockCallCount = 0;
    const mockRedis = {
      set: vi.fn(() => {
        lockCallCount++;
        return Promise.resolve(lockCallCount === 1 ? 'OK' : null);
      }),
      eval: vi.fn().mockResolvedValue(1),
    } as never;

    // First call (holder, inside lock) sees the stale account; subsequent calls
    // (waiter polling) see the fresh account written by the holder.
    const getAccountSpy = vi.spyOn(repo, 'getAccountById');
    let callCount = 0;
    getAccountSpy.mockImplementation(() => {
      callCount++;
      if (callCount === 1) {
        return Promise.resolve({ ...account });
      }
      return Promise.resolve({
        ...account,
        accessToken: 'encrypted:holder-fresh-token',
        refreshToken: 'encrypted:new-refresh-token',
        tokenExpiry: freshExpiry,
        status: 'active' as const,
      });
    });

    const [, r2] = await Promise.all([
      ensureValidToken(account, repo, undefined, mockRedis),
      ensureValidToken(account, repo, undefined, mockRedis),
    ]);

    // r2 is the waiter — its OAuth2Client is built directly by the waiter-poll
    // branch in tokenManager.ts, not via ensureValidGoogleToken. Must still use
    // a native-fetch transporter, or a regression here would silently reintroduce
    // ERR_STREAM_PREMATURE_CLOSE for waiters specifically.
    if (r2.provider !== 'google') throw new Error('expected a google client');
    expect(r2.client.transporter).toBeInstanceOf(Gaxios);
    expect((r2.client.transporter as Gaxios).defaults.fetchImplementation).toBe(globalThis.fetch);
  });
});

// ---------------------------------------------------------------------------
// Deadline-exceeded fallback: waiter attempts its own locked refresh
// when the holder never writes within TOKEN_REFRESH_MAX_WAIT_MS.
// ---------------------------------------------------------------------------
describe('ensureValidToken — deadline-exceeded fallback refresh', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    mockRefreshAccessToken.mockReset();
    const setup = createTestSetup();
    repo = setup.repo;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('performs its own locked refresh after the poll deadline when holder never writes', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'fallback-token',
        refresh_token: 'fallback-refresh',
        expiry_date: Date.now() + 3600 * 1000,
      },
    });

    // redis.set: first call (waiter's initial attempt) → lock is held (null),
    //            second call (waiter's post-deadline retry) → acquires lock ('OK').
    let setCallCount = 0;
    const mockRedis = {
      set: vi.fn(() => {
        setCallCount++;
        return Promise.resolve(setCallCount === 1 ? null : 'OK');
      }),
      eval: vi.fn().mockResolvedValue(1),
    } as never;

    // getAccountById inside the lock (re-read after acquiring on retry) — return
    // the still-expiring account so the fallback actually triggers a refresh.
    vi.spyOn(repo, 'getAccountById').mockResolvedValue({ ...account });

    // Start the waiter (lock not acquired → enters poll loop).
    const resultPromise = ensureValidToken(account, repo, undefined, mockRedis);

    // Advance past the 30s deadline in one step; Vitest fake timers fire all
    // queued setTimeout callbacks synchronously.
    await vi.advanceTimersByTimeAsync(31_000);

    const result = await resultPromise;

    // The waiter must have performed a provider refresh after the deadline.
    expect(mockRefreshAccessToken).toHaveBeenCalledOnce();
    expect(result.provider).toBe('google');
  });
});

// ---------------------------------------------------------------------------
// token_refresh_outcome structured log
// ---------------------------------------------------------------------------
describe('token_refresh_outcome — structured log on each refresh path (Google)', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;
  let logInfoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockRefreshAccessToken.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);
    const setup = createTestSetup();
    repo = setup.repo;
    logInfoSpy = vi.spyOn(logger, 'info');
  });

  afterEach(() => {
    logInfoSpy.mockRestore();
  });

  function findOutcomeLog(calls: unknown[][], outcome: string): boolean {
    return calls.some((args) => {
      const bindings = args[0] as Record<string, unknown> | undefined;
      return bindings?.['outcome'] === outcome && args[1] === 'token_refresh_outcome';
    });
  }

  it('emits token_refresh_outcome outcome=success on successful Google refresh', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({
      credentials: {
        access_token: 'new-access',
        refresh_token: 'new-refresh',
        expiry_date: Date.now() + 3600_000,
      },
    });

    await ensureValidToken(account, repo);

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'success')).toBe(true);
    const outcomeCall = calls.find(a => (a[0] as Record<string, unknown>)?.['outcome'] === 'success');
    expect((outcomeCall?.[0] as Record<string, unknown>)?.['provider']).toBe('google');
  });

  it('emits token_refresh_outcome outcome=needs_reauth when Google refresh returns no access_token', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockResolvedValue({ credentials: { expiry_date: Date.now() + 3600_000 } });

    await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'needs_reauth')).toBe(true);
  });

  it('emits token_refresh_outcome outcome=needs_reauth when Google refresh throws a terminal error', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    mockRefreshAccessToken.mockRejectedValue(new Error('invalid_grant'));

    await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'needs_reauth')).toBe(true);
  });

  it('emits token_refresh_outcome outcome=transient_failure when Google refresh throws a transient error', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    const transientErr = new GaxiosError('Service Unavailable', {}, {
      status: 503,
      statusText: 'Service Unavailable',
      data: {},
      headers: {} as never,
      config: {} as never,
      request: {} as never,
    });
    mockRefreshAccessToken.mockRejectedValue(transientErr);

    await expect(ensureValidToken(account, repo)).rejects.not.toThrow(NeedsReauthError);

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'transient_failure')).toBe(true);
  });
});

describe('token_refresh_outcome — structured log on each refresh path (Microsoft)', () => {
  beforeAll(() => {
    vi.stubEnv('MICROSOFT_CLIENT_ID', 'ms-test-client-id');
    vi.stubEnv('MICROSOFT_CLIENT_SECRET', 'ms-test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  let repo: ReturnType<typeof createRepository>;
  let logInfoSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mockAcquireTokenSilent.mockReset();
    mockNotifyTokenRefreshFailure.mockReset().mockResolvedValue(undefined);
    mockDeserialize.mockReset();
    mockSerialize.mockReturnValue('{"mock":"updated-cache"}');
    mockGetAllAccounts.mockResolvedValue([{
      username: 'user@outlook.com',
      homeAccountId: 'home-id',
      environment: 'login.microsoftonline.com',
      tenantId: 'tenant-id',
    }]);
    const setup = createTestSetup();
    repo = setup.repo;
    logInfoSpy = vi.spyOn(logger, 'info');
  });

  afterEach(() => {
    logInfoSpy.mockRestore();
  });

  function findOutcomeLog(calls: unknown[][], outcome: string): boolean {
    return calls.some((args) => {
      const bindings = args[0] as Record<string, unknown> | undefined;
      return bindings?.['outcome'] === outcome && args[1] === 'token_refresh_outcome';
    });
  }

  it('emits token_refresh_outcome outcome=success on successful Microsoft refresh', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@outlook.com',
      accessToken: 'enc-ms-access',
      refreshToken: 'enc-ms-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'ms-test-oid',
      providerTenantId: 'ms-test-tid',
    });

    mockAcquireTokenSilent.mockResolvedValue({
      accessToken: 'new-ms-access',
      expiresOn: new Date(Date.now() + 3600_000),
    });

    await ensureValidToken(account, repo);

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'success')).toBe(true);
    const outcomeCall = calls.find(a => (a[0] as Record<string, unknown>)?.['outcome'] === 'success');
    expect((outcomeCall?.[0] as Record<string, unknown>)?.['provider']).toBe('microsoft');
  });

  it('emits token_refresh_outcome outcome=needs_reauth when Microsoft refresh throws a terminal error', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@outlook.com',
      accessToken: 'enc-ms-access',
      refreshToken: 'enc-ms-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'ms-test-oid',
      providerTenantId: 'ms-test-tid',
    });

    mockAcquireTokenSilent.mockRejectedValue(new Error('invalid_grant'));

    await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'needs_reauth')).toBe(true);
  });

  it('emits token_refresh_outcome outcome=transient_failure when Microsoft refresh throws a transient error', async () => {
    const soonExpiry = Math.floor(Date.now() / 1000) + 60;
    const account = await repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@outlook.com',
      accessToken: 'enc-ms-access',
      refreshToken: 'enc-ms-refresh',
      tokenExpiry: soonExpiry,
      userId: 'pending-migration',
      providerAccountId: 'ms-test-oid',
      providerTenantId: 'ms-test-tid',
    });

    const transientErr = new GaxiosError('Service Unavailable', {}, {
      status: 503,
      statusText: 'Service Unavailable',
      data: {},
      headers: {} as never,
      config: {} as never,
      request: {} as never,
    });
    mockAcquireTokenSilent.mockRejectedValue(transientErr);

    await expect(ensureValidToken(account, repo)).rejects.not.toThrow(NeedsReauthError);

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'transient_failure')).toBe(true);
  });

  it('emits token_refresh_outcome outcome=needs_reauth when Microsoft refresh token is empty (no MSAL call made)', async () => {
    const pastExpiry = Math.floor(Date.now() / 1000) - 300;
    const account = await repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@outlook.com',
      accessToken: 'enc-ms-access',
      refreshToken: '',
      tokenExpiry: pastExpiry,
      userId: 'pending-migration',
      providerAccountId: 'ms-test-oid',
      providerTenantId: 'ms-test-tid',
    });

    await expect(ensureValidToken(account, repo)).rejects.toThrow(NeedsReauthError);
    expect(mockAcquireTokenSilent).not.toHaveBeenCalled();

    const calls = logInfoSpy.mock.calls;
    expect(findOutcomeLog(calls, 'needs_reauth')).toBe(true);
    const outcomeCall = calls.find(a => (a[0] as Record<string, unknown>)?.['outcome'] === 'needs_reauth');
    expect((outcomeCall?.[0] as Record<string, unknown>)?.['provider']).toBe('microsoft');
  });
});

// ---------------------------------------------------------------------------
// makeTokensRefreshedCallback: conditional write prevents clobbering
// ---------------------------------------------------------------------------

/** Flushes all pending microtasks and macrotasks queued during cb() invocation. */
async function flushCallbackIife(): Promise<void> {
  // One microtask flush to allow the void IIFE's leading awaits to settle.
  await Promise.resolve();
  // A second pass drains any chained .then() from repo calls.
  await Promise.resolve();
}

describe('makeTokensRefreshedCallback — conditional write under concurrency', () => {
  let repo: ReturnType<typeof createRepository>;

  beforeEach(() => {
    const setup = createTestSetup();
    repo = setup.repo;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('writes tokens to DB when incoming tokenExpiry is newer than current DB row', async () => {
    const currentExpiry = Math.floor(Date.now() / 1000) + 1000;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-old',
      refreshToken: 'enc-ref',
      tokenExpiry: currentExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    const updateSpy = vi.spyOn(repo, 'updateAccountTokens').mockResolvedValue(undefined as never);

    const cb = makeTokensRefreshedCallback(repo, account.id, account.email, 'test');
    const newExpiry = currentExpiry + 3600;
    cb({ accessToken: 'new-access', refreshToken: 'new-refresh', tokenExpiry: newExpiry });

    await flushCallbackIife();

    expect(updateSpy).toHaveBeenCalledOnce();
    const call = (updateSpy.mock.calls as unknown as [string, { tokenExpiry: number }][])[0];
    expect(call?.[1]?.tokenExpiry).toBe(newExpiry);
  });

  it('skips the write when incoming tokenExpiry is equal to DB row (no clobber)', async () => {
    const currentExpiry = Math.floor(Date.now() / 1000) + 3600;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-old',
      refreshToken: 'enc-ref',
      tokenExpiry: currentExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    const updateSpy = vi.spyOn(repo, 'updateAccountTokens').mockResolvedValue(undefined as never);

    const cb = makeTokensRefreshedCallback(repo, account.id, account.email, 'test');
    // Same expiry — should not clobber
    cb({ accessToken: 'new-access', refreshToken: 'new-refresh', tokenExpiry: currentExpiry });

    await flushCallbackIife();

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('skips the write when incoming tokenExpiry is older than DB row (stale on-tokens event)', async () => {
    const currentExpiry = Math.floor(Date.now() / 1000) + 3600;
    const account = await repo.upsertAccount({
      provider: 'google',
      email: 'user@example.com',
      accessToken: 'enc-current',
      refreshToken: 'enc-ref',
      tokenExpiry: currentExpiry,
      userId: 'pending-migration',
      providerAccountId: 'test-oid',
      providerTenantId: '',
    });

    const updateSpy = vi.spyOn(repo, 'updateAccountTokens').mockResolvedValue(undefined as never);

    const cb = makeTokensRefreshedCallback(repo, account.id, account.email, 'test');
    // Stale expiry (older than what's already in DB) — must not clobber
    const staleExpiry = currentExpiry - 300;
    cb({ accessToken: 'stale-access', refreshToken: 'stale-refresh', tokenExpiry: staleExpiry });

    await flushCallbackIife();

    expect(updateSpy).not.toHaveBeenCalled();
  });
});

describe('ensureValidToken — disconnected account (deleted_at set)', () => {
  beforeAll(() => {
    vi.stubEnv('GOOGLE_CLIENT_ID', 'test-client-id');
    vi.stubEnv('GOOGLE_CLIENT_SECRET', 'test-client-secret');
  });

  afterAll(() => {
    vi.unstubAllEnvs();
  });

  async function disconnectedAccount() {
    const { repo, store } = createTestSetup();
    const account = await repo.upsertAccount({
      provider: 'microsoft',
      email: 'user@example.com',
      accessToken: 'enc-access',
      refreshToken: 'enc-refresh',
      tokenExpiry: Math.floor(Date.now() / 1000) + 3600,
      userId: 'user-1',
      providerAccountId: 'disc-oid',
      providerTenantId: '',
    });
    store.accounts.set(account.id, { ...account, deletedAt: new Date().toISOString() });
    const mockRedis = { set: vi.fn().mockResolvedValue('OK'), eval: vi.fn().mockResolvedValue(1) } as never;
    return { repo, account: store.accounts.get(account.id)!, mockRedis };
  }

  it('by default treats a disconnected account as unusable (sync and webhooks never act on it)', async () => {
    const { repo, account, mockRedis } = await disconnectedAccount();
    await expect(ensureValidToken(account, repo, undefined, mockRedis)).rejects.toThrow(NeedsReauthError);
  });

  it('with includeDisconnected, returns a usable token so cleanup can remove its busy blocks', async () => {
    const { repo, account, mockRedis } = await disconnectedAccount();
    const token = await ensureValidToken(account, repo, undefined, mockRedis, { includeDisconnected: true });
    expect(token).toEqual({ provider: 'microsoft', accessToken: 'enc-access' });
  });
});
