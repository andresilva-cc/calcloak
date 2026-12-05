import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockSendEmail = vi.fn().mockResolvedValue({ sent: true });
vi.mock('@calcloak/shared/email', () => ({
  sendEmail: mockSendEmail,
}));

const mockRedisSet = vi.fn();
const mockRedisInstance = { set: mockRedisSet };
const mockGetRedis = vi.fn(() => mockRedisInstance);
vi.mock('@calcloak/shared/redis', () => ({
  getRedis: mockGetRedis,
}));

const mockGetUserContact = vi.fn();
vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => ({
    getUserContact: mockGetUserContact,
  })),
}));

vi.mock('../../lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('../render.js', () => ({
  buildActionRequiredEmail: vi.fn(() => ({
    subject: 'Test subject',
    react: { type: 'div', props: {}, key: null },
  })),
}));

describe('sendActionRequiredEmail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');
    vi.stubEnv('RESEND_API_KEY', 'test-key');
    vi.stubEnv('EMAIL_FROM', 'noreply@example.com');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('sends email on first call (cooldown key not yet set)', async () => {
    mockRedisSet.mockResolvedValue('OK');
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: 'en-US' });

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: { provider: 'Google', email: 'user@example.com' },
    });

    expect(mockSendEmail).toHaveBeenCalledOnce();
    const arg = (mockSendEmail.mock.calls as unknown as [{ to: string; subject: string }][])[0]?.[0];
    expect(arg?.to).toBe('user@example.com');
  });

  it('cooldown key includes type — account_disconnected uses distinct key from access_revoked', async () => {
    mockRedisSet.mockResolvedValue('OK');
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: 'en-US' });

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    const setCall = (mockRedisSet.mock.calls as unknown as [string, ...unknown[]][])[0];
    expect(setCall?.[0]).toBe('email-notif:user-1:account_disconnected:/accounts');
  });

  it('skips email when cooldown key already exists (redis.set returns null)', async () => {
    mockRedisSet.mockResolvedValue(null);
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: 'en-US' });

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('two DIFFERENT types with the SAME actionUrl do NOT suppress each other', async () => {
    // NX-aware mock: first SET for a key returns 'OK'; duplicate returns null
    const setKeys = new Set<string>();
    mockRedisSet.mockImplementation((key: string) => {
      if (setKeys.has(key)) {
        return Promise.resolve(null);
      }
      setKeys.add(key);
      return Promise.resolve('OK');
    });
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: 'en-US' });

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');

    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'access_revoked',
      actionUrl: '/accounts',
      params: {},
    });

    const keys = (mockRedisSet.mock.calls as unknown as [string, ...unknown[]][]).map(c => c[0]);
    expect(keys[0]).toBe('email-notif:user-1:account_disconnected:/accounts');
    expect(keys[1]).toBe('email-notif:user-1:access_revoked:/accounts');
    // Genuinely load-bearing: both keys are distinct so both resolve 'OK' and both emails send.
    // If both types collided on one key, the second would return null and sendEmail would be called once.
    expect(mockSendEmail).toHaveBeenCalledTimes(2);
  });

  it('returns early without touching Redis when RESEND_API_KEY is unset', async () => {
    vi.stubEnv('RESEND_API_KEY', undefined as unknown as string);

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(mockGetUserContact).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('returns early without touching Redis when EMAIL_FROM is unset', async () => {
    vi.stubEnv('EMAIL_FROM', undefined as unknown as string);

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(mockGetUserContact).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('returns early without calling getRedis/getUserContact/sendEmail when REDIS_URL is unset', async () => {
    vi.stubEnv('REDIS_URL', undefined as unknown as string);

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    expect(mockGetRedis).not.toHaveBeenCalled();
    expect(mockGetUserContact).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('getCooldownSeconds falls back to 86400 when env var is non-numeric', async () => {
    vi.stubEnv('NOTIFICATION_EMAIL_COOLDOWN_SECONDS', '1h');
    mockRedisSet.mockResolvedValue('OK');
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: 'en-US' });

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    const exArg = (mockRedisSet.mock.calls as unknown as [string, string, string, number, string][])[0]?.[3];
    expect(exArg).toBe(86400);
  });

  it('missing user does NOT set the cooldown (redis.set not called)', async () => {
    mockGetUserContact.mockResolvedValue(undefined);

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-missing',
      type: 'permission_lost',
      actionUrl: '/mappings?highlight=m1',
      params: {},
    });

    expect(mockRedisSet).not.toHaveBeenCalled();
    expect(mockSendEmail).not.toHaveBeenCalled();
  });

  it('builds absolute CTA when WEB_BASE_URL is set', async () => {
    mockRedisSet.mockResolvedValue('OK');
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: null });

    const { buildActionRequiredEmail } = await import('../render.js');
    const buildMock = vi.mocked(buildActionRequiredEmail);

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'permission_lost',
      actionUrl: '/mappings?highlight=m1',
      params: {},
    });

    const ctaArg = (buildMock.mock.calls as unknown as [unknown, unknown, unknown, string][])[0]?.[3];
    expect(ctaArg).toBe('https://app.example.com/mappings?highlight=m1');
  });

  it('builds relative CTA when WEB_BASE_URL is unset', async () => {
    vi.stubEnv('WEB_BASE_URL', undefined as unknown as string);
    mockRedisSet.mockResolvedValue('OK');
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: null });

    const { buildActionRequiredEmail } = await import('../render.js');
    const buildMock = vi.mocked(buildActionRequiredEmail);

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'permission_lost',
      actionUrl: '/mappings?highlight=m2',
      params: {},
    });

    const ctaArg = (buildMock.mock.calls as unknown as [unknown, unknown, unknown, string][])[0]?.[3];
    expect(ctaArg).toBe('/mappings?highlight=m2');
  });

  it('is non-fatal — resolves without throwing when redis.set throws', async () => {
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: 'en-US' });
    mockRedisSet.mockRejectedValue(new Error('redis down'));

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await expect(
      sendActionRequiredEmail({} as never, {
        userId: 'user-1',
        type: 'access_revoked',
        actionUrl: '/accounts',
        params: {},
      }),
    ).resolves.toBeUndefined();
  });

  it('reads cooldown from env per call (getCooldownSeconds)', async () => {
    vi.stubEnv('NOTIFICATION_EMAIL_COOLDOWN_SECONDS', '3600');
    mockRedisSet.mockResolvedValue('OK');
    mockGetUserContact.mockResolvedValue({ email: 'user@example.com', locale: 'en-US' });

    const { sendActionRequiredEmail } = await import('../notificationEmail.js');
    await sendActionRequiredEmail({} as never, {
      userId: 'user-1',
      type: 'account_disconnected',
      actionUrl: '/accounts',
      params: {},
    });

    const exArg = (mockRedisSet.mock.calls as unknown as [string, string, string, number, string][])[0]?.[3];
    expect(exArg).toBe(3600);
  });
});
