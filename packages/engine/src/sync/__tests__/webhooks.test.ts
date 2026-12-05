import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GaxiosError } from 'gaxios';

// Mock google-auth-library (needed by GoogleCalendarProvider constructor)
vi.mock('google-auth-library', () => ({
  OAuth2Client: vi.fn().mockImplementation(() => ({
    on: vi.fn(),
  })),
}));

// Mock googleapis (needed by GoogleCalendarProvider constructor at module load)
vi.mock('googleapis', () => ({
  google: {
    calendar: vi.fn().mockReturnValue({
      events: { watch: vi.fn() },
      channels: { stop: vi.fn() },
    }),
  },
}));

// Mock retry — pass through to avoid timing issues
vi.mock('../../lib/retry.js', () => ({
  withRetry: vi.fn().mockImplementation((fn: () => Promise<unknown>) => fn()),
}));

// Standalone mocks for repository methods — referenced directly to avoid unbound-method lint errors
const mockInsertWebhookSubscription = vi.fn();
const mockUpdateWebhookSubscription = vi.fn();
const mockGetCalendarById = vi.fn();
const mockGetAccountById = vi.fn();
const mockGetExpiringWebhookSubscriptions = vi.fn();
const mockDeleteWebhookSubscription = vi.fn();
const mockUpdateAccountTokens = vi.fn().mockResolvedValue(undefined);
const mockGetSourceCalendarIdsWithMappings = vi.fn();
const mockGetWebhookSubscriptionByCalendarId = vi.fn();
const mockGetCalendarIdsWithWebhookSubscriptions = vi.fn();
const mockGetCalendarsByAccountId = vi.fn();
const mockGetSourceCalendarIdsForAccount = vi.fn();
const mockGetCalendarAccountInfoByIds = vi.fn();
const mockGetWebhookSubscriptionByExternalId = vi.fn();

// Mock the repository module
vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn().mockReturnValue({
    insertWebhookSubscription: mockInsertWebhookSubscription,
    updateWebhookSubscription: mockUpdateWebhookSubscription,
    getCalendarById: mockGetCalendarById,
    getAccountById: mockGetAccountById,
    getExpiringWebhookSubscriptions: mockGetExpiringWebhookSubscriptions,
    deleteWebhookSubscription: mockDeleteWebhookSubscription,
    updateAccountTokens: mockUpdateAccountTokens,
    getSourceCalendarIdsWithMappings: mockGetSourceCalendarIdsWithMappings,
    getWebhookSubscriptionByCalendarId: mockGetWebhookSubscriptionByCalendarId,
    getCalendarIdsWithWebhookSubscriptions: mockGetCalendarIdsWithWebhookSubscriptions,
    getCalendarsByAccountId: mockGetCalendarsByAccountId,
    getSourceCalendarIdsForAccount: mockGetSourceCalendarIdsForAccount,
    getCalendarAccountInfoByIds: mockGetCalendarAccountInfoByIds,
    getWebhookSubscriptionByExternalId: mockGetWebhookSubscriptionByExternalId,
  }),
}));

// Mock logger
vi.mock('../../lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
  captureMessage: vi.fn(),
  withScope: vi.fn((cb: (scope: { setTag: ReturnType<typeof vi.fn>; setExtra: ReturnType<typeof vi.fn> }) => void) => {
    cb({ setTag: vi.fn(), setExtra: vi.fn() });
  }),
}));

// Mock tokenManager (needed by runWebhookRenewal)
vi.mock('../../auth/tokenManager.js', () => ({
  ensureValidToken: vi.fn(),
  makeTokensRefreshedCallback: vi.fn().mockReturnValue(vi.fn()),
  NeedsReauthError: class NeedsReauthError extends Error {
    constructor(email: string) {
      super(`Account ${email} needs re-authentication`);
      this.name = 'NeedsReauthError';
    }
  },
}));

// Mock crypto (needed by ensureValidToken path)
vi.mock('../../lib/crypto.js', () => ({
  encrypt: vi.fn((s: string) => `enc:${s}`),
  decrypt: vi.fn((s: string) => s.replace(/^enc:/, '')),
}));

import * as Sentry from '@sentry/node';
import { google } from 'googleapis';
import { OAuth2Client } from 'google-auth-library';
import { GoogleCalendarProvider } from '../../providers/google.js';
import { MicrosoftCalendarProvider } from '../../providers/microsoft.js';
import logger from '../../lib/logger.js';

// A fake WebhookSubscription row
function makeWebhookSub(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub-1',
    calendarId: 'cal-internal-1',
    provider: 'google',
    externalSubscriptionId: 'channel-abc',
    resourceId: 'resource-abc',
    channelToken: null,
    expiresAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
    createdAt: new Date(),
    ...overrides,
  };
}

describe('createGoogleSubscription', () => {
  const mockDb = {} as never;
  let googleProvider: GoogleCalendarProvider;
  let mockWatchCalendar: ReturnType<typeof vi.fn>;
  let mockStopChannel: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const auth = new OAuth2Client();
    googleProvider = new GoogleCalendarProvider(auth);

    // Spy on the provider methods
    mockWatchCalendar = vi.spyOn(googleProvider, 'watchCalendar').mockResolvedValue({
      channelId: 'channel-id-from-google',
      resourceId: 'res-id-from-google',
      expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
    }) as unknown as ReturnType<typeof vi.fn>;
    mockStopChannel = vi.spyOn(googleProvider, 'stopChannel').mockResolvedValue(undefined) as unknown as ReturnType<typeof vi.fn>;

    const createdSub = makeWebhookSub({
      externalSubscriptionId: 'channel-id-from-google',
      resourceId: 'res-id-from-google',
    });
    mockInsertWebhookSubscription.mockResolvedValue(createdSub);
  });

  it('calls watchCalendar with the calendar external ID, a UUID channel id, and the callback URL', async () => {
    const { createGoogleSubscription } = await import('../webhooks.js');
    const callbackUrl = 'https://api.example.com/v1/webhooks/google';

    await createGoogleSubscription('cal-internal-1', 'primary', googleProvider, callbackUrl, mockDb);

    expect(mockWatchCalendar).toHaveBeenCalledOnce();
    const callArg = (mockWatchCalendar.mock.calls as unknown as [{ calendarId: string; channelId: string; callbackUrl: string; expiration: number }][])[0]?.[0];
    expect(callArg?.calendarId).toBe('primary');
    expect(callArg?.callbackUrl).toBe(callbackUrl);
    expect(typeof callArg?.channelId).toBe('string');
    // expiration should be ~6.5 days from now in ms
    expect(callArg?.expiration).toBeGreaterThan(Date.now() + 6 * 24 * 60 * 60 * 1000 - 1000);
    expect(callArg?.expiration).toBeLessThan(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1000);
  });

  it('inserts a WEBHOOK_SUBSCRIPTION row with provider google and correct fields', async () => {
    const { createGoogleSubscription } = await import('../webhooks.js');

    await createGoogleSubscription('cal-internal-1', 'primary', googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string; provider: string; externalSubscriptionId: string; resourceId: string; expiresAt: Date }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-1');
    expect(insertArg?.provider).toBe('google');
    expect(insertArg?.externalSubscriptionId).toBe('channel-id-from-google');
    expect(insertArg?.resourceId).toBe('res-id-from-google');
    expect(insertArg?.expiresAt).toBeInstanceOf(Date);
  });

  it('returns the created WebhookSubscription record when no conflict', async () => {
    const { createGoogleSubscription } = await import('../webhooks.js');

    const result = await createGoogleSubscription('cal-internal-1', 'primary', googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(result?.externalSubscriptionId).toBe('channel-id-from-google');
    expect(result?.provider).toBe('google');
  });

  it('does not call stopChannel during creation', async () => {
    const { createGoogleSubscription } = await import('../webhooks.js');

    await createGoogleSubscription('cal-internal-1', 'primary', googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(mockStopChannel).not.toHaveBeenCalled();
  });

  it('revokes the orphan Google channel via stopChannel when insert conflicts (W1 / O.59)', async () => {
    // Simulate: another concurrent operation already inserted for this (calendarId, provider)
    mockInsertWebhookSubscription.mockResolvedValueOnce(undefined);
    const { createGoogleSubscription } = await import('../webhooks.js');

    const result = await createGoogleSubscription('cal-internal-1', 'primary', googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(result).toBeUndefined();
    // Orphan channel must be revoked with the channel id returned by watchCalendar
    expect(mockStopChannel).toHaveBeenCalledOnce();
    const stopArg = (mockStopChannel.mock.calls as unknown as [{ channelId: string; resourceId: string | null }][])[0]?.[0];
    expect(stopArg?.channelId).toBe('channel-id-from-google');
    expect(stopArg?.resourceId).toBe('res-id-from-google');
  });
});

describe('renewGoogleSubscription', () => {
  const mockDb = {} as never;
  let googleProvider: GoogleCalendarProvider;
  let mockWatchCalendar: ReturnType<typeof vi.fn>;
  let mockStopChannel: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const auth = new OAuth2Client();
    googleProvider = new GoogleCalendarProvider(auth);

    mockStopChannel = vi.spyOn(googleProvider, 'stopChannel').mockResolvedValue(undefined) as unknown as ReturnType<typeof vi.fn>;
    mockWatchCalendar = vi.spyOn(googleProvider, 'watchCalendar').mockResolvedValue({
      channelId: 'new-channel-id',
      resourceId: 'new-res-id',
      expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
    }) as unknown as ReturnType<typeof vi.fn>;

    // Mock repository getCalendarById to return a calendar row
    mockGetCalendarById.mockResolvedValue({
      id: 'cal-internal-1',
      externalId: 'primary-external',
      accountId: 'acc-1',
      name: 'My Calendar',
      syncToken: null,
      lastSyncedAt: null,
      accessRole: 'owner',
      createdAt: '2026-01-01',
    });

    const renewedSub = makeWebhookSub({ externalSubscriptionId: 'new-channel-id', resourceId: 'new-res-id' });
    mockUpdateWebhookSubscription.mockResolvedValue(renewedSub);
    mockInsertWebhookSubscription.mockResolvedValue(renewedSub);
  });

  it('calls stopChannel with old externalSubscriptionId and resourceId', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });

    await renewGoogleSubscription(existingSub, googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(mockStopChannel).toHaveBeenCalledOnce();
    const stopArg = (mockStopChannel.mock.calls as unknown as [{ channelId: string; resourceId: string }][])[0]?.[0];
    expect(stopArg?.channelId).toBe('old-channel-id');
    expect(stopArg?.resourceId).toBe('old-res-id');
  });

  it('calls watchCalendar to register a new channel after stopping the old one', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });

    await renewGoogleSubscription(existingSub, googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(mockWatchCalendar).toHaveBeenCalledOnce();
  });

  it('updates the WEBHOOK_SUBSCRIPTION row with new ids and expiresAt', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });

    await renewGoogleSubscription(existingSub, googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
    const [updateId, updateData] = (mockUpdateWebhookSubscription.mock.calls as unknown as [string, { externalSubscriptionId: string; resourceId: string | null; expiresAt: Date }][])[0] ?? [];
    expect(updateId).toBe('sub-1');
    expect(updateData?.externalSubscriptionId).toBe('new-channel-id');
    expect(updateData?.resourceId).toBe('new-res-id');
    expect(updateData?.expiresAt).toBeInstanceOf(Date);
  });

  it('returns the updated WebhookSubscription record', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });

    const result = await renewGoogleSubscription(existingSub, googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb);

    expect(result.externalSubscriptionId).toBe('new-channel-id');
  });

  it('treats a 404 from stopChannel as a no-op and continues to register a new channel', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });
    const notFoundError = new GaxiosError('Not Found', {}, { status: 404, statusText: 'Not Found', data: {}, headers: {}, config: {}, request: {} as never });
    mockStopChannel.mockRejectedValueOnce(notFoundError);

    await expect(
      renewGoogleSubscription(existingSub, googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb),
    ).resolves.toBeDefined();

    expect(mockWatchCalendar).toHaveBeenCalledOnce();
    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
  });

  it('re-throws non-404 errors from stopChannel', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });
    const serverError = new GaxiosError('Internal Server Error', {}, { status: 500, statusText: 'Internal Server Error', data: {}, headers: {}, config: {}, request: {} as never });
    mockStopChannel.mockRejectedValueOnce(serverError);

    await expect(
      renewGoogleSubscription(existingSub, googleProvider, 'https://api.example.com/v1/webhooks/google', mockDb),
    ).rejects.toThrow('Internal Server Error');

    expect(mockWatchCalendar).not.toHaveBeenCalled();
  });
});

describe('createMicrosoftSubscription', () => {
  const mockDb = {} as never;
  let msProvider: MicrosoftCalendarProvider;
  let mockCreateGraphSubscription: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    msProvider = new MicrosoftCalendarProvider('ms-access-token');

    mockCreateGraphSubscription = vi.spyOn(msProvider, 'createGraphSubscription').mockResolvedValue({
      id: 'ms-sub-id-1',
      expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
    }) as unknown as ReturnType<typeof vi.fn>;

    const createdSub = makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id-1',
      resourceId: null,
    });
    mockInsertWebhookSubscription.mockResolvedValue(createdSub);
  });

  it('calls createGraphSubscription with notificationUrl, lifecycleNotificationUrl, resource "me/calendars/{externalId}/events", and expirationDateTime ~2.9 days out', async () => {
    const { createMicrosoftSubscription } = await import('../webhooks.js');
    const callbackUrl = 'https://api.example.com/v1/webhooks/microsoft';

    await createMicrosoftSubscription('cal-internal-1', 'cal-external-id-ms', msProvider, callbackUrl, mockDb);

    expect(mockCreateGraphSubscription).toHaveBeenCalledOnce();
    const callArg = (mockCreateGraphSubscription.mock.calls as unknown as [{ notificationUrl: string; lifecycleNotificationUrl: string; resource: string; expirationDateTime: string }][])[0]?.[0];
    expect(callArg?.notificationUrl).toBe(callbackUrl);
    expect(callArg?.lifecycleNotificationUrl).toBe(callbackUrl);
    expect(callArg?.resource).toBe('me/calendars/cal-external-id-ms/events');
    // expirationDateTime should be ~2.9 days from now
    const expDate = new Date(callArg?.expirationDateTime ?? '');
    expect(expDate.getTime()).toBeGreaterThan(Date.now() + 2 * 24 * 60 * 60 * 1000);
    expect(expDate.getTime()).toBeLessThan(Date.now() + 3 * 24 * 60 * 60 * 1000 + 1000);
  });

  it('inserts a WEBHOOK_SUBSCRIPTION row with provider microsoft, calendarId set, and resourceId null', async () => {
    const { createMicrosoftSubscription } = await import('../webhooks.js');

    await createMicrosoftSubscription('cal-internal-1', 'cal-external-id-ms', msProvider, 'https://api.example.com/v1/webhooks/microsoft', mockDb);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string; provider: string; externalSubscriptionId: string; resourceId: null; expiresAt: Date }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-1');
    expect(insertArg?.provider).toBe('microsoft');
    expect(insertArg?.externalSubscriptionId).toBe('ms-sub-id-1');
    expect(insertArg?.resourceId).toBeNull();
    expect(insertArg?.expiresAt).toBeInstanceOf(Date);
  });

  it('returns the created WebhookSubscription record when no conflict', async () => {
    const { createMicrosoftSubscription } = await import('../webhooks.js');

    const result = await createMicrosoftSubscription('cal-internal-1', 'cal-external-id-ms', msProvider, 'https://api.example.com/v1/webhooks/microsoft', mockDb);

    expect(result?.provider).toBe('microsoft');
    expect(result?.externalSubscriptionId).toBe('ms-sub-id-1');
  });

  it('revokes the orphan Microsoft subscription via deleteGraphSubscription when insert conflicts (W1 / O.59)', async () => {
    // Simulate: another concurrent operation already inserted for this (calendarId, provider)
    mockInsertWebhookSubscription.mockResolvedValueOnce(undefined);
    const mockDeleteGraphSubscription = vi.spyOn(msProvider, 'deleteGraphSubscription').mockResolvedValue(undefined) as unknown as ReturnType<typeof vi.fn>;

    const { createMicrosoftSubscription } = await import('../webhooks.js');

    const result = await createMicrosoftSubscription('cal-internal-1', 'cal-external-id-ms', msProvider, 'https://api.example.com/v1/webhooks/microsoft', mockDb);

    expect(result).toBeUndefined();
    // Orphan subscription must be deleted with the id returned by createGraphSubscription
    expect(mockDeleteGraphSubscription).toHaveBeenCalledOnce();
    const [deletedId] = (mockDeleteGraphSubscription.mock.calls as unknown as [string][])[0] ?? [];
    expect(deletedId).toBe('ms-sub-id-1');
  });
});

describe('renewMicrosoftSubscription', () => {
  const mockDb = {} as never;
  let msProvider: MicrosoftCalendarProvider;
  let mockRenewGraphSubscription: ReturnType<typeof vi.fn>;

  const PROVIDER_CONFIRMED_EXPIRY = new Date(Date.now() + 1.5 * 24 * 60 * 60 * 1000).toISOString();

  beforeEach(() => {
    vi.clearAllMocks();
    msProvider = new MicrosoftCalendarProvider('ms-access-token');

    mockRenewGraphSubscription = vi.spyOn(msProvider, 'renewGraphSubscription').mockResolvedValue({
      expirationDateTime: PROVIDER_CONFIRMED_EXPIRY,
    }) as unknown as ReturnType<typeof vi.fn>;

    const renewedSub = makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id-1',
      resourceId: null,
    });
    mockUpdateWebhookSubscription.mockResolvedValue(renewedSub);
  });

  it('calls renewGraphSubscription with the subscription id and new expirationDateTime ~2.9 days out', async () => {
    const { renewMicrosoftSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id-1',
      resourceId: null,
    });

    await renewMicrosoftSubscription(existingSub as never, msProvider, mockDb);

    expect(mockRenewGraphSubscription).toHaveBeenCalledOnce();
    const callArg = (mockRenewGraphSubscription.mock.calls as unknown as [{ subscriptionId: string; expirationDateTime: string }][])[0]?.[0];
    expect(callArg?.subscriptionId).toBe('ms-sub-id-1');
    expect(typeof callArg?.expirationDateTime).toBe('string');
    const expDate = new Date(callArg?.expirationDateTime ?? '');
    expect(expDate.getTime()).toBeGreaterThan(Date.now() + 2 * 24 * 60 * 60 * 1000);
  });

  it('updates the WEBHOOK_SUBSCRIPTION row with the new expiresAt', async () => {
    const { renewMicrosoftSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-id-1', resourceId: null });

    await renewMicrosoftSubscription(existingSub as never, msProvider, mockDb);

    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
    const [updateId, updateData] = (mockUpdateWebhookSubscription.mock.calls as unknown as [string, { expiresAt: Date }][])[0] ?? [];
    expect(updateId).toBe('sub-1');
    expect(updateData?.expiresAt).toBeInstanceOf(Date);
  });

  it('returns the updated WebhookSubscription record', async () => {
    const { renewMicrosoftSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-id-1', resourceId: null });

    const result = await renewMicrosoftSubscription(existingSub as never, msProvider, mockDb);

    expect(result.externalSubscriptionId).toBe('ms-sub-id-1');
  });

  // Regression: Graph can return a shorter expiry than requested — store the response value
  it('stores the provider-confirmed expirationDateTime, not the locally-requested value', async () => {
    // Provider returns a shorter expiry (1.5 days) than the requested ~2.9 days
    mockRenewGraphSubscription.mockResolvedValue({ expirationDateTime: PROVIDER_CONFIRMED_EXPIRY });

    const { renewMicrosoftSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-id-1', resourceId: null });

    await renewMicrosoftSubscription(existingSub as never, msProvider, mockDb);

    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
    const [, updateData] = (mockUpdateWebhookSubscription.mock.calls as unknown as [string, { expiresAt: Date }][])[0] ?? [];
    // Must match the provider-confirmed time, not the locally-requested ~2.9-day window
    expect(updateData?.expiresAt.getTime()).toBeCloseTo(new Date(PROVIDER_CONFIRMED_EXPIRY).getTime(), -2);
    expect(updateData?.expiresAt.getTime()).toBeLessThan(Date.now() + 2 * 24 * 60 * 60 * 1000);
  });
});

describe('createGoogleSubscription — channel token', () => {
  const mockDb = {} as never;
  let googleProvider: GoogleCalendarProvider;
  let mockWatchCalendar: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const auth = new OAuth2Client();
    googleProvider = new GoogleCalendarProvider(auth);

    mockWatchCalendar = vi.spyOn(googleProvider, 'watchCalendar').mockResolvedValue({
      channelId: 'channel-id-from-google',
      resourceId: 'res-id-from-google',
      expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
    }) as unknown as ReturnType<typeof vi.fn>;

    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({
      externalSubscriptionId: 'channel-id-from-google',
      resourceId: 'res-id-from-google',
    }));
  });

  it('passes a token field to watchCalendar', async () => {
    const { createGoogleSubscription } = await import('../webhooks.js');
    await createGoogleSubscription('cal-internal-1', 'primary', googleProvider, 'https://example.com/google', mockDb);

    const callArg = (mockWatchCalendar.mock.calls as unknown as [{ token?: string }][])[0]?.[0];
    expect(callArg?.token).toBeDefined();
    expect(typeof callArg?.token).toBe('string');
    expect(callArg?.token?.length).toBe(64); // 32 bytes hex
  });

  it('stores the encrypted channelToken in insertWebhookSubscription', async () => {
    const { createGoogleSubscription } = await import('../webhooks.js');
    await createGoogleSubscription('cal-internal-1', 'primary', googleProvider, 'https://example.com/google', mockDb);

    const watchArg = (mockWatchCalendar.mock.calls as unknown as [{ token?: string }][])[0]?.[0];
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ channelToken: string | null }][])[0]?.[0];
    expect(insertArg?.channelToken).toBeDefined();
    expect(typeof insertArg?.channelToken).toBe('string');
    // The encrypt mock prepends 'enc:'
    expect(insertArg?.channelToken).toMatch(/^enc:/);
    // Plaintext token passed to provider must not be stored verbatim
    expect(insertArg?.channelToken).not.toBe(watchArg?.token);
  });
});

describe('renewGoogleSubscription — channel token', () => {
  const mockDb = {} as never;
  let googleProvider: GoogleCalendarProvider;
  let mockWatchCalendar: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    const auth = new OAuth2Client();
    googleProvider = new GoogleCalendarProvider(auth);

    vi.spyOn(googleProvider, 'stopChannel').mockResolvedValue(undefined);
    mockWatchCalendar = vi.spyOn(googleProvider, 'watchCalendar').mockResolvedValue({
      channelId: 'new-channel-id',
      resourceId: 'new-res-id',
      expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
    }) as unknown as ReturnType<typeof vi.fn>;

    mockGetCalendarById.mockResolvedValue({
      id: 'cal-internal-1',
      externalId: 'primary-external',
      accountId: 'acc-1',
      name: 'My Calendar',
      syncToken: null,
      lastSyncedAt: null,
      accessRole: 'owner',
      createdAt: '2026-01-01',
    });

    mockUpdateWebhookSubscription.mockResolvedValue(makeWebhookSub({
      externalSubscriptionId: 'new-channel-id',
      resourceId: 'new-res-id',
    }));
  });

  it('passes a fresh token field to watchCalendar on renewal', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });

    await renewGoogleSubscription(existingSub, googleProvider, 'https://example.com/google', mockDb);

    const callArg = (mockWatchCalendar.mock.calls as unknown as [{ token?: string }][])[0]?.[0];
    expect(callArg?.token).toBeDefined();
    expect(typeof callArg?.token).toBe('string');
    expect(callArg?.token?.length).toBe(64);
  });

  it('stores the encrypted fresh channelToken in updateWebhookSubscription', async () => {
    const { renewGoogleSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({ externalSubscriptionId: 'old-channel-id', resourceId: 'old-res-id' });

    await renewGoogleSubscription(existingSub, googleProvider, 'https://example.com/google', mockDb);

    const watchArg = (mockWatchCalendar.mock.calls as unknown as [{ token?: string }][])[0]?.[0];
    const [, updateData] = (mockUpdateWebhookSubscription.mock.calls as unknown as [string, { channelToken?: string }][])[0] ?? [];
    expect(updateData?.channelToken).toBeDefined();
    expect(updateData?.channelToken).toMatch(/^enc:/);
    // Plaintext token passed to provider must not be stored verbatim
    expect(updateData?.channelToken).not.toBe(watchArg?.token);
  });
});

describe('createMicrosoftSubscription — clientState', () => {
  const mockDb = {} as never;
  let msProvider: MicrosoftCalendarProvider;
  let mockCreateGraphSubscription: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    msProvider = new MicrosoftCalendarProvider('ms-access-token');

    mockCreateGraphSubscription = vi.spyOn(msProvider, 'createGraphSubscription').mockResolvedValue({
      id: 'ms-sub-id-1',
      expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
    }) as unknown as ReturnType<typeof vi.fn>;

    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id-1',
      resourceId: null,
    }));
  });

  it('passes a clientState to createGraphSubscription', async () => {
    const { createMicrosoftSubscription } = await import('../webhooks.js');
    await createMicrosoftSubscription('cal-internal-1', 'cal-external-id-ms', msProvider, 'https://example.com/microsoft', mockDb);

    const callArg = (mockCreateGraphSubscription.mock.calls as unknown as [{ clientState?: string }][])[0]?.[0];
    expect(callArg?.clientState).toBeDefined();
    expect(typeof callArg?.clientState).toBe('string');
    expect(callArg?.clientState?.length).toBe(64);
  });

  it('stores the encrypted clientState as channelToken in insertWebhookSubscription', async () => {
    const { createMicrosoftSubscription } = await import('../webhooks.js');
    await createMicrosoftSubscription('cal-internal-1', 'cal-external-id-ms', msProvider, 'https://example.com/microsoft', mockDb);

    const createArg = (mockCreateGraphSubscription.mock.calls as unknown as [{ clientState?: string }][])[0]?.[0];
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ channelToken?: string }][])[0]?.[0];
    expect(insertArg?.channelToken).toBeDefined();
    expect(insertArg?.channelToken).toMatch(/^enc:/);
    // Plaintext clientState passed to provider must not be stored verbatim
    expect(insertArg?.channelToken).not.toBe(createArg?.clientState);
  });
});

describe('renewMicrosoftSubscription — clientState re-sent', () => {
  const mockDb = {} as never;
  let msProvider: MicrosoftCalendarProvider;
  let mockRenewGraphSubscription: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    msProvider = new MicrosoftCalendarProvider('ms-access-token');

    mockRenewGraphSubscription = vi.spyOn(msProvider, 'renewGraphSubscription').mockResolvedValue({
      expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
    }) as unknown as ReturnType<typeof vi.fn>;

    mockUpdateWebhookSubscription.mockResolvedValue(makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id-1',
      resourceId: null,
    }));
  });

  it('passes clientState to renewGraphSubscription when sub has a channelToken', async () => {
    const { renewMicrosoftSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id-1',
      resourceId: null,
      channelToken: 'enc:my-client-state',
    });

    await renewMicrosoftSubscription(existingSub as never, msProvider, mockDb);

    const callArg = (mockRenewGraphSubscription.mock.calls as unknown as [{ clientState?: string }][])[0]?.[0];
    // decrypt mock removes 'enc:' prefix
    expect(callArg?.clientState).toBe('my-client-state');
  });

  it('does not pass clientState when channelToken is null', async () => {
    const { renewMicrosoftSubscription } = await import('../webhooks.js');
    const existingSub = makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id-1',
      resourceId: null,
      channelToken: null,
    });

    await renewMicrosoftSubscription(existingSub as never, msProvider, mockDb);

    const callArg = (mockRenewGraphSubscription.mock.calls as unknown as [{ clientState?: string }][])[0]?.[0];
    expect(callArg?.clientState).toBeUndefined();
  });
});

describe('createSubscriptionsForAccount', () => {
  let googleProvider: GoogleCalendarProvider;
  let microsoftProvider: MicrosoftCalendarProvider;
  let mockWatchCalendar: ReturnType<typeof vi.fn>;
  let mockCreateGraphSubscription: ReturnType<typeof vi.fn>;
  const mockDb = {} as never;

  const calRow = {
    id: 'cal-internal-1',
    externalId: 'primary-external',
    accountId: 'acc-1',
    name: 'My Calendar',
    syncToken: null,
    lastSyncedAt: null,
    accessRole: 'owner',
    createdAt: '2026-01-01',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', 'https://api.example.com');

    const auth = new OAuth2Client();
    googleProvider = new GoogleCalendarProvider(auth);
    microsoftProvider = new MicrosoftCalendarProvider('ms-access-token');

    mockWatchCalendar = vi.spyOn(googleProvider, 'watchCalendar').mockResolvedValue({
      channelId: 'channel-new',
      resourceId: 'res-new',
      expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
    }) as unknown as ReturnType<typeof vi.fn>;

    mockCreateGraphSubscription = vi.spyOn(microsoftProvider, 'createGraphSubscription').mockResolvedValue({
      id: 'ms-sub-new',
      expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
    }) as unknown as ReturnType<typeof vi.fn>;

    const createdSub = makeWebhookSub({ externalSubscriptionId: 'channel-new' });
    mockInsertWebhookSubscription.mockResolvedValue(createdSub);

    // Default repo mocks: account has one calendar, it is a source calendar
    mockGetCalendarsByAccountId.mockResolvedValue([calRow]);
    mockGetSourceCalendarIdsForAccount.mockResolvedValue(['cal-internal-1']);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('skips subscription creation and logs a warning when WEBHOOK_CALLBACK_BASE_URL is not set', async () => {
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', undefined as unknown as string);
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb);

    expect(mockWatchCalendar).not.toHaveBeenCalled();
    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('creates a Google subscription for each source calendar in the account', async () => {
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb);

    expect(mockWatchCalendar).toHaveBeenCalledOnce();
    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string; provider: string }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-1');
    expect(insertArg?.provider).toBe('google');
  });

  it('creates a Microsoft subscription per source calendar in the account', async () => {
    const msSub = makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-new', resourceId: null });
    mockInsertWebhookSubscription.mockResolvedValue(msSub);
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'microsoft', microsoftProvider, mockDb);

    expect(mockCreateGraphSubscription).toHaveBeenCalledOnce();
    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string; provider: string }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-1');
    expect(insertArg?.provider).toBe('microsoft');
  });

  it('skips calendars that are not source calendars in any sync mapping', async () => {
    // Account has two calendars, but only one is a source calendar in a mapping
    const otherCal = { ...calRow, id: 'cal-other', externalId: 'other-external' };
    mockGetCalendarsByAccountId.mockResolvedValue([calRow, otherCal]);
    // Only cal-internal-1 is a source calendar
    mockGetSourceCalendarIdsForAccount.mockResolvedValue(['cal-internal-1']);
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb);

    expect(mockWatchCalendar).toHaveBeenCalledOnce();
    const callArg = (mockWatchCalendar.mock.calls as unknown as [{ calendarId: string }][])[0]?.[0];
    expect(callArg?.calendarId).toBe('primary-external');
  });

  it('does nothing when the account has no calendars', async () => {
    mockGetCalendarsByAccountId.mockResolvedValue([]);
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb);

    expect(mockWatchCalendar).not.toHaveBeenCalled();
  });

  it('does nothing when no account calendars are source calendars', async () => {
    mockGetSourceCalendarIdsForAccount.mockResolvedValue([]);
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb);

    expect(mockWatchCalendar).not.toHaveBeenCalled();
  });

  it('logs a warning and continues (best-effort) when subscription creation fails for one calendar', async () => {
    const cal2 = { ...calRow, id: 'cal-internal-2', externalId: 'external-2' };
    mockGetCalendarsByAccountId.mockResolvedValue([calRow, cal2]);
    mockGetSourceCalendarIdsForAccount.mockResolvedValue(['cal-internal-1', 'cal-internal-2']);
    const createdSub = makeWebhookSub({ externalSubscriptionId: 'channel-new' });
    mockInsertWebhookSubscription
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValue(createdSub);
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    // Should not throw even though first subscription creation fails
    await expect(
      createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb),
    ).resolves.toBeUndefined();

    // Second calendar still processed
    expect(mockWatchCalendar).toHaveBeenCalledTimes(2);
  });

  it('skips provider create call when a subscription already exists for a source calendar (Google)', async () => {
    // Existing sub already in DB for this calendar — pre-check should short-circuit
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(makeWebhookSub());
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb);

    // Pre-check found existing subscription — provider create must NOT be called
    expect(mockWatchCalendar).not.toHaveBeenCalled();
    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('skips provider create call when a subscription already exists for a source calendar (Microsoft)', async () => {
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(makeWebhookSub({ provider: 'microsoft' }));
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'microsoft', microsoftProvider, mockDb);

    expect(mockCreateGraphSubscription).not.toHaveBeenCalled();
    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  // complementary: no existing sub → create IS called
  it('calls provider create when no existing subscription is found for a source calendar', async () => {
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(undefined);
    const { createSubscriptionsForAccount } = await import('../webhooks.js');

    await createSubscriptionsForAccount('acc-1', 'google', googleProvider, mockDb);

    expect(mockWatchCalendar).toHaveBeenCalledOnce();
    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
  });
});

describe('ensureSubscriptionsForSourceCalendars', () => {
  const mockDb = {} as never;

  const calRow = {
    id: 'cal-internal-1',
    externalId: 'primary-external',
    accountId: 'acc-1',
    name: 'My Calendar',
    syncToken: null,
    lastSyncedAt: null,
    accessRole: 'owner',
    createdAt: '2026-01-01',
  };

  const activeAccount = {
    id: 'acc-1',
    userId: 'user-1',
    provider: 'google',
    email: 'user@example.com',
    accessToken: 'enc:access-token',
    refreshToken: 'enc:refresh-token',
    tokenExpiry: 9999999999,
    status: 'active',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  function makeMockOAuth2Client() {
    return new OAuth2Client();
  }

  function getCalendarMock() {
    const calendarFn = vi.mocked(google.calendar);
    if (calendarFn.mock.results.length === 0) {
      const auth = new OAuth2Client();
      new GoogleCalendarProvider(auth);
    }
    return calendarFn.mock.results[0]?.value as { events: { watch: ReturnType<typeof vi.fn> }; channels: { stop: ReturnType<typeof vi.fn> } } | undefined;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', 'https://api.example.com');

    const cal = getCalendarMock();
    if (cal) {
      cal.channels.stop.mockResolvedValue({ data: {} });
      cal.events.watch.mockResolvedValue({
        data: {
          id: 'new-channel-id',
          resourceId: 'new-res-id',
          expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
        },
      });
    }

    mockGetCalendarById.mockResolvedValue(calRow);
    mockGetAccountById.mockResolvedValue(activeAccount);
    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({ externalSubscriptionId: 'new-channel-id' }));

    // Default repo mocks: one source calendar, no existing subscriptions
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-internal-1']);
    mockGetCalendarIdsWithWebhookSubscriptions.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does nothing when there are no active sync mappings', async () => {
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue([]);
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('does nothing when all source calendars already have subscriptions', async () => {
    mockGetCalendarIdsWithWebhookSubscriptions.mockResolvedValue(['cal-internal-1']);
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('creates a subscription for a source calendar that has no existing subscription', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string; provider: string }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-1');
    expect(insertArg?.provider).toBe('google');
  });

  it('only creates subscriptions for source calendars missing one (positive + negative case)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    // Two source calendars; one already has a subscription
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-internal-1', 'cal-internal-2']);
    mockGetCalendarIdsWithWebhookSubscriptions.mockResolvedValue(['cal-internal-1']);
    // getCalendarById called for cal-internal-2 only
    mockGetCalendarById.mockResolvedValue({ ...calRow, id: 'cal-internal-2', externalId: 'external-2' });
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-2');
  });

  it('skips and logs WARN when calendar is not found in db', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-missing']);
    mockGetCalendarById.mockResolvedValue(undefined);
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('Calendar not found'),
    )).toBe(true);
  });

  it('skips and logs WARN when account is not found for a calendar', async () => {
    mockGetAccountById.mockResolvedValue(undefined);
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('Account not found'),
    )).toBe(true);
  });

  it('skips and logs WARN when account needs_reauth', async () => {
    mockGetAccountById.mockResolvedValue({ ...activeAccount, status: 'needs_reauth' });
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('needs_reauth'),
    )).toBe(true);
  });

  it('does not throw when subscription creation fails — best-effort', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockInsertWebhookSubscription.mockRejectedValueOnce(new Error('network error'));
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await expect(ensureSubscriptionsForSourceCalendars(mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('Failed to create'),
    )).toBe(true);
  });

  it('continues to the next calendar when one creation fails', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-internal-1', 'cal-internal-2']);
    // Return different calendars for each getCalendarById call
    mockGetCalendarById
      .mockResolvedValueOnce({ ...calRow, id: 'cal-internal-1', externalId: 'external-1' })
      .mockResolvedValueOnce({ ...calRow, id: 'cal-internal-2', externalId: 'external-2' });
    // First creation fails, second succeeds
    mockInsertWebhookSubscription
      .mockRejectedValueOnce(new Error('API error'))
      .mockResolvedValue(makeWebhookSub({ externalSubscriptionId: 'new-channel-id' }));
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledTimes(2);
  });

  it('skips when WEBHOOK_CALLBACK_BASE_URL is not set', async () => {
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', undefined as unknown as string);
    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('creates a Microsoft subscription per source calendar that has no existing subscription', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-access-token' });

    const msCalRow = { ...calRow, id: 'cal-ms-1', externalId: 'ms-cal-external-id', accountId: 'ms-acc-1' };
    const msAccount = { ...activeAccount, id: 'ms-acc-1', provider: 'microsoft' };
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-ms-1']);
    mockGetCalendarById.mockResolvedValue(msCalRow);
    mockGetAccountById.mockResolvedValue(msAccount);

    // Mock MicrosoftCalendarProvider.createGraphSubscription
    const mockMsProvider = {
      createGraphSubscription: vi.fn().mockResolvedValue({
        id: 'ms-sub-new',
        expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    const msSub = makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-new', resourceId: null, calendarId: 'cal-ms-1' });
    mockInsertWebhookSubscription.mockResolvedValue(msSub);

    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string; provider: string }][])[0]?.[0];
    expect(insertArg?.provider).toBe('microsoft');
    expect(insertArg?.calendarId).toBe('cal-ms-1');
  });

  it('does not create a duplicate Microsoft subscription when the calendar already has one', async () => {
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-ms-1']);
    // Calendar already has a subscription — excluded from missingIds
    mockGetCalendarIdsWithWebhookSubscriptions.mockResolvedValue(['cal-ms-1']);

    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    // The pre-filter removed cal-ms-1 from missingIds — the loop body never ran
    expect(mockGetCalendarById).not.toHaveBeenCalled();
    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('creates one Microsoft subscription per source calendar when the account has multiple source calendars', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-access-token' });

    const msAccount = { ...activeAccount, id: 'ms-acc-1', provider: 'microsoft' };
    const msCal1 = { ...calRow, id: 'cal-ms-1', externalId: 'ms-cal-1', accountId: 'ms-acc-1' };
    const msCal2 = { ...calRow, id: 'cal-ms-2', externalId: 'ms-cal-2', accountId: 'ms-acc-1' };
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-ms-1', 'cal-ms-2']);
    mockGetCalendarById
      .mockResolvedValueOnce(msCal1)
      .mockResolvedValueOnce(msCal2);
    mockGetAccountById.mockResolvedValue(msAccount);

    const mockMsProvider = {
      createGraphSubscription: vi.fn().mockResolvedValue({
        id: 'ms-sub-new',
        expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    mockInsertWebhookSubscription
      .mockResolvedValueOnce(makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-1', resourceId: null, calendarId: 'cal-ms-1' }))
      .mockResolvedValueOnce(makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-2', resourceId: null, calendarId: 'cal-ms-2' }));

    const { ensureSubscriptionsForSourceCalendars } = await import('../webhooks.js');

    await ensureSubscriptionsForSourceCalendars(mockDb, null);

    // One subscription per calendar
    expect(mockInsertWebhookSubscription).toHaveBeenCalledTimes(2);
  });
});

describe('runWebhookRenewal', () => {
  const mockDb = {} as never;

  const calRow = {
    id: 'cal-internal-1',
    externalId: 'primary-external',
    accountId: 'acc-1',
    name: 'My Calendar',
    syncToken: null,
    lastSyncedAt: null,
    accessRole: 'owner',
    createdAt: '2026-01-01',
  };

  const activeAccount = {
    id: 'acc-1',
    userId: 'user-1',
    provider: 'google',
    email: 'user@example.com',
    accessToken: 'enc:access-token',
    refreshToken: 'enc:refresh-token',
    tokenExpiry: 9999999999,
    status: 'active',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  const needsReauthAccount = { ...activeAccount, status: 'needs_reauth' };

  // Access the shared googleapis calendar mock created in the module-level vi.mock.
  // All GoogleCalendarProvider instances share the same underlying mock calendar object,
  // since google.calendar() always returns the same mockReturnValue object.
  function getCalendarMock() {
    // Trigger a call to google.calendar() to ensure mock.results has an entry
    const calendarFn = vi.mocked(google.calendar);
    if (calendarFn.mock.results.length === 0) {
      const auth = new OAuth2Client();
      new GoogleCalendarProvider(auth);
    }
    return calendarFn.mock.results[0]?.value as { events: { watch: ReturnType<typeof vi.fn> }; channels: { stop: ReturnType<typeof vi.fn> } } | undefined;
  }

  // A proper mock OAuth2Client (has the required .on() method)
  function makeMockOAuth2Client() {
    return new OAuth2Client();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', 'https://api.example.com');

    // Default: no source calendars in mappings → ensureSubscriptionsForSourceCalendars is a fast no-op
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue([]);
    mockGetCalendarIdsWithWebhookSubscriptions.mockResolvedValue([]);

    // Set up default successful behaviour on the shared googleapis mock
    const cal = getCalendarMock();
    if (cal) {
      cal.channels.stop.mockResolvedValue({ data: {} });
      cal.events.watch.mockResolvedValue({
        data: {
          id: 'new-channel-id',
          resourceId: 'new-res-id',
          expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
        },
      });
    }

    mockGetCalendarById.mockResolvedValue(calRow);
    mockGetAccountById.mockResolvedValue(activeAccount);
    mockDeleteWebhookSubscription.mockResolvedValue(undefined);
    mockUpdateWebhookSubscription.mockResolvedValue(makeWebhookSub({
      externalSubscriptionId: 'new-channel-id',
      resourceId: 'new-res-id',
      expiresAt: new Date(Date.now() + 6 * 24 * 60 * 60 * 1000),
    }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does nothing when no subscriptions are expiring within 24 hours', async () => {
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([]);
    const { runWebhookRenewal } = await import('../webhooks.js');

    await runWebhookRenewal(mockDb, null);

    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
    expect(mockUpdateWebhookSubscription).not.toHaveBeenCalled();
  });

  it('returns early and logs a warning when WEBHOOK_CALLBACK_BASE_URL is not set', async () => {
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', undefined as unknown as string);
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([makeWebhookSub()]);
    const { runWebhookRenewal } = await import('../webhooks.js');

    await runWebhookRenewal(mockDb, null);

    expect(mockUpdateWebhookSubscription).not.toHaveBeenCalled();
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[0] === 'string' && c[0].includes('WEBHOOK_CALLBACK_BASE_URL'),
    )).toBe(true);
  });

  it('calls getExpiringWebhookSubscriptions with a threshold of now + 24 hours', async () => {
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([]);
    const { runWebhookRenewal } = await import('../webhooks.js');

    const before = Date.now();
    await runWebhookRenewal(mockDb, null);
    const after = Date.now();

    expect(mockGetExpiringWebhookSubscriptions).toHaveBeenCalledOnce();
    const threshold = (mockGetExpiringWebhookSubscriptions.mock.calls as unknown as Array<[Date]>)[0]?.[0];
    expect(threshold).toBeInstanceOf(Date);
    const thresholdTime = (threshold as Date).getTime();
    expect(thresholdTime).toBeGreaterThanOrEqual(before + 24 * 60 * 60 * 1000 - 100);
    expect(thresholdTime).toBeLessThanOrEqual(after + 24 * 60 * 60 * 1000 + 100);
  });

  it('renews a google subscription expiring within 24 hours and updates expires_at', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const expiringSub = makeWebhookSub({
      expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000), // 1 hour from now
    });
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([expiringSub]);
    const { runWebhookRenewal } = await import('../webhooks.js');

    await runWebhookRenewal(mockDb, null);

    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
    const [updateId, updateData] = (mockUpdateWebhookSubscription.mock.calls as unknown as [string, { expiresAt: Date }][])[0] ?? [];
    expect(updateId).toBe('sub-1');
    expect(updateData?.expiresAt).toBeInstanceOf(Date);
    expect(updateData?.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('skips a subscription whose account has status needs_reauth and logs a warning', async () => {
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([makeWebhookSub()]);
    mockGetAccountById.mockResolvedValue(needsReauthAccount);
    const { runWebhookRenewal } = await import('../webhooks.js');

    await runWebhookRenewal(mockDb, null);

    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
    expect(mockUpdateWebhookSubscription).not.toHaveBeenCalled();
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('needs_reauth'),
    )).toBe(true);
  });

  it('does not throw when account is needs_reauth — worker continues', async () => {
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([makeWebhookSub()]);
    mockGetAccountById.mockResolvedValue(needsReauthAccount);
    const { runWebhookRenewal } = await import('../webhooks.js');

    await expect(runWebhookRenewal(mockDb, null)).resolves.toBeUndefined();
  });

  it('deletes the subscription row and logs WARN when renewal API fails', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockGetExpiringWebhookSubscriptions.mockResolvedValue([makeWebhookSub()]);
    const cal = getCalendarMock();
    if (cal) {
      cal.events.watch.mockRejectedValueOnce(new Error('Google API 503'));
    }
    const { runWebhookRenewal } = await import('../webhooks.js');

    await runWebhookRenewal(mockDb, null);

    expect(mockDeleteWebhookSubscription).toHaveBeenCalledOnce();
    expect((mockDeleteWebhookSubscription.mock.calls as unknown as [string][][])[0]?.[0]).toBe('sub-1');
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('renewal'),
    )).toBe(true);
    // Sentry captures the actual error (not a message) so the stack is attached
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalledOnce();
  });

  it('does not throw when renewal API fails — worker does not crash', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockGetExpiringWebhookSubscriptions.mockResolvedValue([makeWebhookSub()]);
    const cal = getCalendarMock();
    if (cal) {
      cal.events.watch.mockRejectedValueOnce(new Error('Google API 503'));
    }
    const { runWebhookRenewal } = await import('../webhooks.js');

    await expect(runWebhookRenewal(mockDb, null)).resolves.toBeUndefined();
  });

  it('does not call updateWebhookSubscription for subscriptions not in expiring list (negative case)', async () => {
    // Subscriptions beyond 24h are excluded at the DB query level; confirm empty list = no calls
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([]);
    const { runWebhookRenewal } = await import('../webhooks.js');

    await runWebhookRenewal(mockDb, null);

    expect(mockUpdateWebhookSubscription).not.toHaveBeenCalled();
  });

  it('continues to the next subscription when one renewal fails', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const sub1 = makeWebhookSub({ id: 'sub-1', expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000) });
    const sub2 = makeWebhookSub({ id: 'sub-2', expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000) });
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([sub1, sub2]);

    // sub1 watch fails, sub2 succeeds
    const cal = getCalendarMock();
    if (cal) {
      cal.events.watch
        .mockRejectedValueOnce(new Error('API failure for sub1'))
        .mockResolvedValue({
          data: {
            id: 'new-channel-sub2',
            resourceId: 'new-res-sub2',
            expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
          },
        });
    }

    const { runWebhookRenewal } = await import('../webhooks.js');
    await runWebhookRenewal(mockDb, null);

    // sub1 deleted, sub2 updated
    expect(mockDeleteWebhookSubscription).toHaveBeenCalledOnce();
    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
  });

  it('skips subscription when calendar is not found and logs a warning', async () => {
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([makeWebhookSub()]);
    mockGetCalendarById.mockResolvedValue(undefined);
    const { runWebhookRenewal } = await import('../webhooks.js');

    await expect(runWebhookRenewal(mockDb, null)).resolves.toBeUndefined();

    expect(mockUpdateWebhookSubscription).not.toHaveBeenCalled();
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
  });

  it('renews a Microsoft subscription by calling renewMicrosoftSubscription (calendar FK account lookup)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-access-token' });

    const msCal = { ...calRow, id: 'cal-ms-1', externalId: 'ms-cal-external-id', accountId: 'ms-acc-1' };
    const msAccount = {
      ...activeAccount,
      id: 'ms-acc-1',
      provider: 'microsoft',
    };
    const expiringSub = makeWebhookSub({
      id: 'ms-sub-1',
      provider: 'microsoft',
      calendarId: 'cal-ms-1',
      externalSubscriptionId: 'ms-ext-sub-id',
      resourceId: null,
      channelToken: 'enc:my-client-state',
      expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000),
    });
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([expiringSub]);
    mockGetCalendarById.mockResolvedValue(msCal);
    mockGetAccountById.mockResolvedValue(msAccount);
    const updatedSub = makeWebhookSub({
      id: 'ms-sub-1',
      provider: 'microsoft',
      calendarId: 'cal-ms-1',
      externalSubscriptionId: 'ms-ext-sub-id',
      resourceId: null,
      expiresAt: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000),
    });
    mockUpdateWebhookSubscription.mockResolvedValue(updatedSub);

    // Spy on MicrosoftCalendarProvider.renewGraphSubscription
    const confirmedExpiry = new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString();
    const mockMsProvider = {
      renewGraphSubscription: vi.fn().mockResolvedValue({ expirationDateTime: confirmedExpiry }),
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    const { runWebhookRenewal } = await import('../webhooks.js');
    await runWebhookRenewal(mockDb, null);

    // renewGraphSubscription called with the subscription ID
    expect(mockMsProvider.renewGraphSubscription).toHaveBeenCalledOnce();
    const callArg = (mockMsProvider.renewGraphSubscription.mock.calls as unknown as [{ subscriptionId: string; expirationDateTime: string; clientState?: string }][])[0]?.[0];
    expect(callArg?.subscriptionId).toBe('ms-ext-sub-id');
    expect(typeof callArg?.expirationDateTime).toBe('string');

    // DB row updated with new expiresAt
    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
  });

  it('passes the decrypted clientState to renewGraphSubscription for Microsoft subscriptions', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-access-token' });

    const msCal = { ...calRow, id: 'cal-ms-1', externalId: 'ms-cal-external-id', accountId: 'ms-acc-1' };
    const msAccount = {
      ...activeAccount,
      id: 'ms-acc-1',
      provider: 'microsoft',
    };
    const expiringSub = makeWebhookSub({
      id: 'ms-sub-1',
      provider: 'microsoft',
      calendarId: 'cal-ms-1',
      externalSubscriptionId: 'ms-ext-sub-id',
      resourceId: null,
      channelToken: 'enc:stored-client-state',
      expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000),
    });
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([expiringSub]);
    mockGetCalendarById.mockResolvedValue(msCal);
    mockGetAccountById.mockResolvedValue(msAccount);
    mockUpdateWebhookSubscription.mockResolvedValue(expiringSub);

    const mockMsProvider = {
      renewGraphSubscription: vi.fn().mockResolvedValue({
        expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
      }),
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    const { runWebhookRenewal } = await import('../webhooks.js');
    await runWebhookRenewal(mockDb, null);

    // decrypt mock removes 'enc:' prefix → clientState is 'stored-client-state'
    const callArg = (mockMsProvider.renewGraphSubscription.mock.calls as unknown as [{ clientState?: string }][])[0]?.[0];
    expect(callArg?.clientState).toBe('stored-client-state');
  });

  it('calls ensureSubscriptionsForSourceCalendars at the end when there are no expiring subscriptions', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockGetExpiringWebhookSubscriptions.mockResolvedValue([]);
    // One source calendar with no existing subscription → ensure step creates one
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-internal-1']);
    mockGetCalendarIdsWithWebhookSubscriptions.mockResolvedValue([]);
    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({ externalSubscriptionId: 'new-channel-id' }));

    const { runWebhookRenewal } = await import('../webhooks.js');
    await runWebhookRenewal(mockDb, null);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
  });

  it('calls ensureSubscriptionsForSourceCalendars at the end even when subscriptions are renewed', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const expiringSub = makeWebhookSub({ expiresAt: new Date(Date.now() + 1 * 60 * 60 * 1000) });
    mockGetExpiringWebhookSubscriptions.mockResolvedValue([expiringSub]);
    mockUpdateWebhookSubscription.mockResolvedValue(makeWebhookSub({ externalSubscriptionId: 'new-channel-id' }));

    // ensureSubscriptionsForSourceCalendars should run after the renewal loop:
    // one source calendar with no existing subscription → creates one
    mockGetSourceCalendarIdsWithMappings.mockResolvedValue(['cal-internal-1']);
    mockGetCalendarIdsWithWebhookSubscriptions.mockResolvedValue([]);
    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({ externalSubscriptionId: 'inserted-new-channel-id' }));

    const { runWebhookRenewal } = await import('../webhooks.js');
    await runWebhookRenewal(mockDb, null);

    // updateWebhookSubscription from renewal + insertWebhookSubscription from ensure step
    expect(mockUpdateWebhookSubscription).toHaveBeenCalledOnce();
    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
  });
});

describe('ensureSubscriptionForCalendar', () => {
  const mockDb = {} as never;

  const calRow = {
    id: 'cal-internal-1',
    externalId: 'primary-external',
    accountId: 'acc-1',
    name: 'My Calendar',
    syncToken: null,
    lastSyncedAt: null,
    accessRole: 'owner',
    createdAt: '2026-01-01',
  };

  const activeAccount = {
    id: 'acc-1',
    userId: 'user-1',
    provider: 'google',
    email: 'user@example.com',
    accessToken: 'enc:access-token',
    refreshToken: 'enc:refresh-token',
    tokenExpiry: 9999999999,
    status: 'active',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  function makeMockOAuth2Client() {
    return new OAuth2Client();
  }

  function getCalendarMock() {
    const calendarFn = vi.mocked(google.calendar);
    if (calendarFn.mock.results.length === 0) {
      const auth = new OAuth2Client();
      new GoogleCalendarProvider(auth);
    }
    return calendarFn.mock.results[0]?.value as { events: { watch: ReturnType<typeof vi.fn> }; channels: { stop: ReturnType<typeof vi.fn> } } | undefined;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', 'https://api.example.com');

    const cal = getCalendarMock();
    if (cal) {
      cal.events.watch.mockResolvedValue({
        data: {
          id: 'new-channel-id',
          resourceId: 'new-res-id',
          expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
        },
      });
    }

    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(undefined);
    mockGetCalendarById.mockResolvedValue(calRow);
    mockGetAccountById.mockResolvedValue(activeAccount);
    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({ externalSubscriptionId: 'new-channel-id' }));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does nothing when WEBHOOK_CALLBACK_BASE_URL is not set', async () => {
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', undefined as unknown as string);
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('does nothing when the calendar already has a subscription', async () => {
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(makeWebhookSub());
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('creates a subscription when the calendar has no existing subscription', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string; provider: string }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-1');
    expect(insertArg?.provider).toBe('google');
  });

  it('does not create a subscription for a different calendar ID (negative scope case)', async () => {
    // cal-internal-2 has no subscription; verify the O(1) lookup is scoped to the requested calendar
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(undefined);
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    mockGetCalendarById.mockResolvedValue({ ...calRow, id: 'cal-internal-2', externalId: 'external-2' });

    await ensureSubscriptionForCalendar('cal-internal-2', mockDb, null);

    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    const insertArg = (mockInsertWebhookSubscription.mock.calls as unknown as [{ calendarId: string }][])[0]?.[0];
    expect(insertArg?.calendarId).toBe('cal-internal-2');
    // Verify the lookup was scoped to cal-internal-2, not a full-table scan
    const lookupArg = (mockGetWebhookSubscriptionByCalendarId.mock.calls as unknown as [string][][])[0]?.[0];
    expect(lookupArg).toBe('cal-internal-2');
  });

  it('skips and logs WARN when calendar is not found', async () => {
    mockGetCalendarById.mockResolvedValue(undefined);
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    await ensureSubscriptionForCalendar('cal-missing', mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('Calendar not found'),
    )).toBe(true);
  });

  it('skips and logs WARN when account needs_reauth', async () => {
    mockGetAccountById.mockResolvedValue({ ...activeAccount, status: 'needs_reauth' });
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null);

    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('needs_reauth'),
    )).toBe(true);
  });

  it('does not throw when subscription creation fails — best-effort', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockInsertWebhookSubscription.mockRejectedValueOnce(new Error('API error'));
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    await expect(ensureSubscriptionForCalendar('cal-internal-1', mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('Failed to create'),
    )).toBe(true);
  });

  // force path THROWS so BullMQ can retry
  it('force=true: THROWS when recreate fails after delete (enables BullMQ retry)', async () => {
    const existingSub = makeWebhookSub({ id: 'sub-stale', calendarId: 'cal-internal-1', provider: 'google' });
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(existingSub);
    mockDeleteWebhookSubscription.mockResolvedValue(undefined);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    // Simulate a transient failure during the recreate (insert/provider call)
    mockInsertWebhookSubscription.mockRejectedValueOnce(new Error('transient DB error'));
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    // force=true must RE-THROW so the BullMQ worker marks the job failed and retries
    await expect(ensureSubscriptionForCalendar('cal-internal-1', mockDb, null, true)).rejects.toThrow('transient DB error');

    // Delete was called (subscription row already removed before the error)
    expect(mockDeleteWebhookSubscription).toHaveBeenCalledOnce();
  });

  // non-force path stays best-effort (no throw)
  it('force=false: swallows errors from subscription creation (best-effort reconciler path)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockInsertWebhookSubscription.mockRejectedValueOnce(new Error('transient error'));
    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    // force=false (default) must NOT throw — reconciler covers the gap
    await expect(ensureSubscriptionForCalendar('cal-internal-1', mockDb, null, false)).resolves.toBeUndefined();
  });

  it('force=true: deletes the existing subscription row then creates a fresh one', async () => {
    const existingSub = makeWebhookSub({ id: 'sub-stale', calendarId: 'cal-internal-1', provider: 'google' });
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(existingSub);
    mockDeleteWebhookSubscription.mockResolvedValue(undefined);
    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({ id: 'sub-fresh', externalSubscriptionId: 'new-channel-id' }));

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null, true);

    // Stale row must be deleted
    expect(mockDeleteWebhookSubscription).toHaveBeenCalledOnce();
    const [deletedId] = (mockDeleteWebhookSubscription.mock.calls as unknown as [string][])[0] ?? [];
    expect(deletedId).toBe('sub-stale');
    // New subscription must be created
    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
    // Delete MUST happen before insert (not the reverse)
    expect(mockDeleteWebhookSubscription.mock.invocationCallOrder[0]).toBeLessThan(
      mockInsertWebhookSubscription.mock.invocationCallOrder[0] ?? Infinity,
    );
  });

  // negative control
  it('force=false (default): skips when existing subscription row is found', async () => {
    const existingSub = makeWebhookSub({ id: 'sub-existing', calendarId: 'cal-internal-1', provider: 'google' });
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(existingSub);

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null);

    // Must not delete or create
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
    expect(mockInsertWebhookSubscription).not.toHaveBeenCalled();
  });

  it('force=true: no-op delete when no existing subscription row (idempotent)', async () => {
    // No existing sub — force=true should proceed straight to create without trying to delete
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(undefined);
    mockInsertWebhookSubscription.mockResolvedValue(makeWebhookSub({ id: 'sub-new', externalSubscriptionId: 'new-channel-id' }));

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null, true);

    // No existing row — no delete needed
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
    // But creation must happen
    expect(mockInsertWebhookSubscription).toHaveBeenCalledOnce();
  });
});

// Regression: TOCTOU race — two concurrent ensureSubscriptionForCalendar calls
// must result in exactly one DB row and one live provider subscription (O.59 / O.55).
// The "loser" (whose DB insert hits the unique constraint) must revoke its orphan
// provider-side subscription so only one live channel remains.
//
// The mock enforces the real (calendar_id, provider) unique constraint:
// the first insert succeeds; a second insert for the same pair returns undefined,
// mirroring onConflictDoNothing. Tests drive two concurrent calls so the revoke
// would be MISSING if onConflictDoNothing or the revoke logic were removed.
describe('ensureSubscriptionForCalendar — race / onConflictDoNothing (O.59)', () => {
  const mockDb = {} as never;

  const calRow = {
    id: 'cal-internal-1',
    externalId: 'primary-external',
    accountId: 'acc-1',
    name: 'My Calendar',
    syncToken: null,
    lastSyncedAt: null,
    accessRole: 'owner',
    createdAt: '2026-01-01',
  };

  const activeAccount = {
    id: 'acc-1',
    userId: 'user-1',
    provider: 'google',
    email: 'user@example.com',
    accessToken: 'enc:access-token',
    refreshToken: 'enc:refresh-token',
    tokenExpiry: 9999999999,
    status: 'active',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  function makeMockOAuth2Client() {
    return new OAuth2Client();
  }

  /** Stateful insert mock that enforces the (calendarId, provider) unique constraint. */
  function makeConstraintInsertMock() {
    const inserted = new Set<string>();
    return vi.fn().mockImplementation((data: { calendarId: string; provider: string; externalSubscriptionId: string; resourceId: string | null }) => {
      const key = `${data.calendarId}:${data.provider}`;
      if (inserted.has(key)) {
        return Promise.resolve(undefined); // mirrors onConflictDoNothing
      }
      inserted.add(key);
      return Promise.resolve(makeWebhookSub({
        calendarId: data.calendarId,
        provider: data.provider,
        externalSubscriptionId: data.externalSubscriptionId,
        resourceId: data.resourceId,
      }));
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('WEBHOOK_CALLBACK_BASE_URL', 'https://api.example.com');

    // Both concurrent callers see no existing subscription (they race past the early-exit check)
    mockGetWebhookSubscriptionByCalendarId.mockResolvedValue(undefined);
    mockGetCalendarById.mockResolvedValue(calRow);
    mockGetAccountById.mockResolvedValue(activeAccount);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('Google: loser of concurrent race revokes its orphan channel via stopChannel (O.59)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    // Constraint-enforcing mock: first insert wins, second returns undefined
    mockInsertWebhookSubscription.mockImplementation(makeConstraintInsertMock());

    // Spy on the prototype so we capture the stopChannel call regardless of which instance is created
    const stopChannelSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'stopChannel').mockResolvedValue(undefined);

    // watchCalendar returns a unique channelId each call so both workers get their own channel
    let watchCallCount = 0;
    vi.spyOn(GoogleCalendarProvider.prototype, 'watchCalendar').mockImplementation(() => {
      watchCallCount++;
      return Promise.resolve({
        channelId: `channel-${watchCallCount}`,
        resourceId: `res-${watchCallCount}`,
        expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
      });
    });

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    // Two concurrent calls — both get past the early-exit check (no existing sub)
    await Promise.all([
      ensureSubscriptionForCalendar('cal-internal-1', mockDb, null),
      ensureSubscriptionForCalendar('cal-internal-1', mockDb, null),
    ]);

    // Both workers created a provider channel
    expect(watchCallCount).toBe(2);
    // Exactly two inserts were attempted; the constraint mock returns undefined on the second
    expect(mockInsertWebhookSubscription).toHaveBeenCalledTimes(2);
    // Loser revoked its orphan channel
    expect(stopChannelSpy).toHaveBeenCalledOnce();
    // The revoked channelId is the loser's (either channel-1 or channel-2 — whichever lost)
    const stopArg = (stopChannelSpy.mock.calls as unknown as [{ channelId: string; resourceId: string | null }][])[0]?.[0];
    expect(typeof stopArg?.channelId).toBe('string');
    expect(stopArg?.channelId).toMatch(/^channel-/);
  });

  it('Google: winner of concurrent race does NOT call stopChannel (O.59)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    // Only one call — first insert always wins, no conflict
    mockInsertWebhookSubscription.mockResolvedValueOnce(makeWebhookSub({ externalSubscriptionId: 'channel-winner' }));

    const stopChannelSpy = vi.spyOn(GoogleCalendarProvider.prototype, 'stopChannel').mockResolvedValue(undefined);
    vi.spyOn(GoogleCalendarProvider.prototype, 'watchCalendar').mockResolvedValue({
      channelId: 'channel-winner',
      resourceId: 'res-winner',
      expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
    });

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    await ensureSubscriptionForCalendar('cal-internal-1', mockDb, null);

    expect(stopChannelSpy).not.toHaveBeenCalled();
  });

  it('Google: orphan revoke failure is logged as WARN and does not throw (best-effort cleanup)', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: makeMockOAuth2Client() as never });

    mockInsertWebhookSubscription.mockImplementation(makeConstraintInsertMock());

    let watchCallCount2 = 0;
    vi.spyOn(GoogleCalendarProvider.prototype, 'watchCalendar').mockImplementation(() => {
      watchCallCount2++;
      return Promise.resolve({
        channelId: `channel-${watchCallCount2}`,
        resourceId: `res-${watchCallCount2}`,
        expiration: String(Date.now() + 6 * 24 * 60 * 60 * 1000),
      });
    });

    // Loser's stopChannel call fails
    vi.spyOn(GoogleCalendarProvider.prototype, 'stopChannel').mockRejectedValue(new Error('Google revoke failed'));

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    await expect(
      Promise.all([
        ensureSubscriptionForCalendar('cal-internal-1', mockDb, null),
        ensureSubscriptionForCalendar('cal-internal-1', mockDb, null),
      ]),
    ).resolves.toBeDefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('orphan Google channel'),
    )).toBe(true);
  });

  it('Microsoft: loser of concurrent race revokes its orphan subscription via deleteGraphSubscription (O.59)', async () => {
    const msCalRow = { ...calRow, id: 'cal-ms-1', externalId: 'ms-cal-external', accountId: 'ms-acc-1' };
    const msAccount = { ...activeAccount, id: 'ms-acc-1', provider: 'microsoft' };

    mockGetCalendarById.mockResolvedValue(msCalRow);
    mockGetAccountById.mockResolvedValue(msAccount);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-access-token' });

    // Constraint-enforcing mock: first insert wins, second returns undefined
    mockInsertWebhookSubscription.mockImplementation(makeConstraintInsertMock());

    const mockDeleteGraphSubscription = vi.fn().mockResolvedValue(undefined);
    let msCreateCount = 0;
    const mockMsProvider = {
      createGraphSubscription: vi.fn().mockImplementation(() => {
        msCreateCount++;
        return Promise.resolve({
          id: `ms-sub-${msCreateCount}`,
          expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
        });
      }),
      deleteGraphSubscription: mockDeleteGraphSubscription,
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');

    // Two concurrent calls — both get past the early-exit check
    await Promise.all([
      ensureSubscriptionForCalendar('cal-ms-1', mockDb, null),
      ensureSubscriptionForCalendar('cal-ms-1', mockDb, null),
    ]);

    // Both created a provider subscription
    expect(mockMsProvider.createGraphSubscription).toHaveBeenCalledTimes(2);
    // Exactly two inserts attempted; constraint mock returns undefined on the second
    expect(mockInsertWebhookSubscription).toHaveBeenCalledTimes(2);
    // Loser revoked its orphan subscription
    expect(mockDeleteGraphSubscription).toHaveBeenCalledOnce();
    const [deletedId] = (mockDeleteGraphSubscription.mock.calls as unknown as [string][])[0] ?? [];
    // The deleted id is whichever subscription lost (ms-sub-1 or ms-sub-2)
    expect(deletedId).toMatch(/^ms-sub-/);
  });

  it('Microsoft: winner of concurrent race does NOT call deleteGraphSubscription (O.59)', async () => {
    const msCalRow = { ...calRow, id: 'cal-ms-1', externalId: 'ms-cal-external', accountId: 'ms-acc-1' };
    const msAccount = { ...activeAccount, id: 'ms-acc-1', provider: 'microsoft' };

    mockGetCalendarById.mockResolvedValue(msCalRow);
    mockGetAccountById.mockResolvedValue(msAccount);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-access-token' });

    const mockDeleteGraphSubscription = vi.fn().mockResolvedValue(undefined);
    const mockMsProvider = {
      createGraphSubscription: vi.fn().mockResolvedValue({
        id: 'ms-sub-id',
        expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
      }),
      deleteGraphSubscription: mockDeleteGraphSubscription,
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    // Single insert always succeeds — no conflict
    mockInsertWebhookSubscription.mockResolvedValueOnce(makeWebhookSub({
      provider: 'microsoft',
      externalSubscriptionId: 'ms-sub-id',
      calendarId: 'cal-ms-1',
      resourceId: null,
    }));

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    await ensureSubscriptionForCalendar('cal-ms-1', mockDb, null);

    expect(mockMsProvider.createGraphSubscription).toHaveBeenCalledOnce();
    expect(mockDeleteGraphSubscription).not.toHaveBeenCalled();
  });

  it('Microsoft: orphan revoke failure is logged as WARN and does not throw (best-effort cleanup)', async () => {
    const msCalRow = { ...calRow, id: 'cal-ms-1', externalId: 'ms-cal-external', accountId: 'ms-acc-1' };
    const msAccount = { ...activeAccount, id: 'ms-acc-1', provider: 'microsoft' };

    mockGetCalendarById.mockResolvedValue(msCalRow);
    mockGetAccountById.mockResolvedValue(msAccount);

    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'ms-access-token' });

    mockInsertWebhookSubscription.mockImplementation(makeConstraintInsertMock());

    let msCount = 0;
    const mockMsProvider = {
      createGraphSubscription: vi.fn().mockImplementation(() => {
        msCount++;
        return Promise.resolve({
          id: `ms-sub-${msCount}`,
          expirationDateTime: new Date(Date.now() + 2.9 * 24 * 60 * 60 * 1000).toISOString(),
        });
      }),
      deleteGraphSubscription: vi.fn().mockRejectedValue(new Error('Graph delete failed')),
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    const { ensureSubscriptionForCalendar } = await import('../webhooks.js');
    await expect(
      Promise.all([
        ensureSubscriptionForCalendar('cal-ms-1', mockDb, null),
        ensureSubscriptionForCalendar('cal-ms-1', mockDb, null),
      ]),
    ).resolves.toBeDefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('orphan Microsoft subscription'),
    )).toBe(true);
  });
});

describe('reauthorizeMicrosoftSubscription', () => {
  const mockDb = {} as never;
  let msProvider: MicrosoftCalendarProvider;
  let mockReauthorizeSubscription: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    // Use a plain mock object instead of vi.spyOn to avoid prototype interference from prior tests
    mockReauthorizeSubscription = vi.fn().mockResolvedValue(undefined);
    msProvider = { reauthorizeSubscription: mockReauthorizeSubscription } as unknown as MicrosoftCalendarProvider;
  });

  it('calls reauthorizeSubscription with the external subscription ID', async () => {
    const { reauthorizeMicrosoftSubscription } = await import('../webhooks.js');
    const sub = makeWebhookSub({
      provider: 'microsoft',
      calendarId: 'cal-internal-1',
      externalSubscriptionId: 'ms-sub-ext-1',
      resourceId: null,
    });

    await reauthorizeMicrosoftSubscription(sub, msProvider, mockDb);

    expect(mockReauthorizeSubscription).toHaveBeenCalledOnce();
    const [subscriptionId] = (mockReauthorizeSubscription.mock.calls as unknown as [string][])[0] ?? [];
    expect(subscriptionId).toBe('ms-sub-ext-1');
  });

  it('resolves without deleting the subscription on success', async () => {
    const { reauthorizeMicrosoftSubscription } = await import('../webhooks.js');
    const sub = makeWebhookSub({ provider: 'microsoft', externalSubscriptionId: 'ms-sub-ext-2', calendarId: 'cal-internal-1' });

    await reauthorizeMicrosoftSubscription(sub, msProvider, mockDb);

    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
  });

  it('deletes the subscription row when reauthorizeSubscription throws', async () => {
    mockReauthorizeSubscription.mockRejectedValueOnce(new Error('Graph reauthorize failed'));
    mockDeleteWebhookSubscription.mockResolvedValue(undefined);

    const { reauthorizeMicrosoftSubscription } = await import('../webhooks.js');
    const sub = makeWebhookSub({ id: 'sub-to-delete', provider: 'microsoft', externalSubscriptionId: 'ms-sub-ext-3', calendarId: 'cal-internal-1' });

    await reauthorizeMicrosoftSubscription(sub, msProvider, mockDb);

    expect(mockDeleteWebhookSubscription).toHaveBeenCalledOnce();
    const [deletedId] = (mockDeleteWebhookSubscription.mock.calls as unknown as [string][])[0] ?? [];
    expect(deletedId).toBe('sub-to-delete');
  });

  it('does not throw even when the delete also fails', async () => {
    mockReauthorizeSubscription.mockRejectedValueOnce(new Error('reauthorize failed'));
    mockDeleteWebhookSubscription.mockRejectedValueOnce(new Error('delete also failed'));

    const { reauthorizeMicrosoftSubscription } = await import('../webhooks.js');
    const sub = makeWebhookSub({ id: 'sub-double-fail', provider: 'microsoft', externalSubscriptionId: 'ms-sub-ext-4', calendarId: 'cal-internal-1' });

    await expect(reauthorizeMicrosoftSubscription(sub, msProvider, mockDb)).resolves.toBeUndefined();
  });
});

describe('reauthorizeSubscriptionForId', () => {
  const mockDb = {} as never;

  const activeAccount = {
    id: 'acc-ms-1',
    userId: 'user-1',
    provider: 'microsoft',
    email: 'user@example.com',
    accessToken: 'enc:access-token',
    refreshToken: 'enc:refresh-token',
    tokenExpiry: 9999999999,
    status: 'active',
    createdAt: '2026-01-01',
    updatedAt: '2026-01-01',
  };

  const msCalRow = {
    id: 'cal-ms-1',
    externalId: 'ms-cal-external-id',
    accountId: 'acc-ms-1',
    name: 'My Microsoft Calendar',
    syncToken: null,
    lastSyncedAt: null,
    accessRole: 'owner',
    createdAt: '2026-01-01',
  };

  const msSub = () => makeWebhookSub({
    id: 'sub-ms-1',
    provider: 'microsoft',
    calendarId: 'cal-ms-1',
    externalSubscriptionId: 'ms-ext-sub-reauth-1',
    resourceId: null,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetWebhookSubscriptionByExternalId.mockResolvedValue(msSub());
    mockGetCalendarById.mockResolvedValue(msCalRow);
    mockGetAccountById.mockResolvedValue(activeAccount);
    mockDeleteWebhookSubscription.mockResolvedValue(undefined);
  });

  it('logs a warning and returns without throwing when the subscription is not found', async () => {
    mockGetWebhookSubscriptionByExternalId.mockResolvedValue(undefined);
    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await expect(reauthorizeSubscriptionForId('unknown-ext-id', mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('subscription not found'),
    )).toBe(true);
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
  });

  it('logs a warning and returns without throwing when the subscription calendar is not found', async () => {
    mockGetCalendarById.mockResolvedValue(undefined);
    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await expect(reauthorizeSubscriptionForId('ms-ext-sub-reauth-1', mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('calendar not found'),
    )).toBe(true);
  });

  it('logs a warning and returns without throwing when the account is not found', async () => {
    mockGetAccountById.mockResolvedValue(undefined);
    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await expect(reauthorizeSubscriptionForId('ms-ext-sub-reauth-1', mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('account not found'),
    )).toBe(true);
  });

  it('logs a warning and returns without throwing when account status is needs_reauth', async () => {
    mockGetAccountById.mockResolvedValue({ ...activeAccount, status: 'needs_reauth' });
    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await expect(reauthorizeSubscriptionForId('ms-ext-sub-reauth-1', mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('needs_reauth'),
    )).toBe(true);
  });

  it('obtains a fresh token, creates a MicrosoftCalendarProvider, and calls reauthorizeMicrosoftSubscription on success', async () => {
    const { ensureValidToken, NeedsReauthError } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'microsoft', accessToken: 'fresh-ms-token' });

    const mockMsProvider = {
      reauthorizeSubscription: vi.fn().mockResolvedValue(undefined),
    };
    vi.spyOn(
      await import('../../providers/microsoft.js'),
      'MicrosoftCalendarProvider',
    ).mockImplementation(() => mockMsProvider as never);

    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await reauthorizeSubscriptionForId('ms-ext-sub-reauth-1', mockDb, null);

    expect(ensureValidToken).toHaveBeenCalledOnce();
    expect(mockMsProvider.reauthorizeSubscription).toHaveBeenCalledOnce();
    const [calledWithId] = (mockMsProvider.reauthorizeSubscription.mock.calls as unknown as [string][])[0] ?? [];
    expect(calledWithId).toBe('ms-ext-sub-reauth-1');

    // On success — no deletion
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();

    void NeedsReauthError; // suppress unused-import lint
  });

  it('catches NeedsReauthError from ensureValidToken and does NOT delete the subscription row — returns early before calling the provider', async () => {
    const { ensureValidToken, NeedsReauthError } = await import('../../auth/tokenManager.js');
    vi.mocked(ensureValidToken).mockRejectedValueOnce(new NeedsReauthError('user@example.com'));

    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await expect(reauthorizeSubscriptionForId('ms-ext-sub-reauth-1', mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('re-auth'),
    )).toBe(true);
    // NeedsReauthError is a handled terminal error — subscription row must be cleaned up
    // (actual deletion happens inside reauthorizeMicrosoftSubscription on provider error, but
    // the ensureValidToken NeedsReauthError path returns early without calling the provider)
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
  });

  it('re-throws non-NeedsReauthError errors from ensureValidToken for BullMQ retry', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    const networkErr = new Error('ECONNRESET: network failure');
    vi.mocked(ensureValidToken).mockRejectedValueOnce(networkErr);

    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await expect(reauthorizeSubscriptionForId('ms-ext-sub-reauth-1', mockDb, null)).rejects.toThrow('ECONNRESET: network failure');
  });

  it('logs a warning and returns without throwing when the token provider is not microsoft', async () => {
    const { ensureValidToken } = await import('../../auth/tokenManager.js');
    // ensureValidToken returns a google token (shouldn't happen for a Microsoft sub, but guard exists)
    vi.mocked(ensureValidToken).mockResolvedValue({ provider: 'google', client: new OAuth2Client() as never });

    const { reauthorizeSubscriptionForId } = await import('../webhooks.js');

    await expect(reauthorizeSubscriptionForId('ms-ext-sub-reauth-1', mockDb, null)).resolves.toBeUndefined();

    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.some(
      (c: unknown[]) => typeof c[1] === 'string' && c[1].includes('not a Microsoft account'),
    )).toBe(true);
    expect(mockDeleteWebhookSubscription).not.toHaveBeenCalled();
  });
});
