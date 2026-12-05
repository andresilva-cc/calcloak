/**
 * Notification generation
 * Tests for createNotification, notifyTokenRefreshFailure, and notifyAccessRevoked.
 *
 * Trigger 1 (three consecutive sync failures → notification) is tested in
 * scheduler.test.ts because it requires the full scheduler context.
 * Trigger 2 (token refresh failure) and Trigger 3 (access revoked) are tested
 * here because they are standalone helpers in notifications.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Standalone mock functions referenced in both the factory and the tests
const mockInsertNotification = vi.fn().mockResolvedValue(undefined);
const mockGetUnreadNotificationForUser = vi.fn().mockResolvedValue(undefined);
const mockGetAccountsNeedingReauth = vi.fn().mockResolvedValue([]);
const mockGetRecentNotificationForUser = vi.fn().mockResolvedValue(undefined);

vi.mock('../../db/repository.js', () => ({
  createRepository: vi.fn(() => ({
    insertNotification: mockInsertNotification,
    getUnreadNotificationForUser: mockGetUnreadNotificationForUser,
    getAccountsNeedingReauth: mockGetAccountsNeedingReauth,
    getRecentNotificationForUser: mockGetRecentNotificationForUser,
  })),
}));

vi.mock('../../lib/logger.js', () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const mockSendActionRequiredEmail = vi.fn().mockResolvedValue(undefined);
const mockGetCooldownSeconds = vi.fn().mockReturnValue(86400);
vi.mock('../../email/notificationEmail.js', () => ({
  sendActionRequiredEmail: mockSendActionRequiredEmail,
  getCooldownSeconds: mockGetCooldownSeconds,
}));

const mockCaptureException = vi.fn();
const mockCaptureMessage = vi.fn();
vi.mock('@sentry/node', () => ({
  captureException: mockCaptureException,
  captureMessage: mockCaptureMessage,
}));

describe('createNotification', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('inserts a notification row with all required fields', async () => {
    const { createNotification } = await import('../notifications.js');
    const mockDb = {} as never;

    await createNotification(mockDb, {
      userId: 'user-1',
      severity: 'error',
      title: 'notifications.sync_failed_title',
      description: 'notifications.sync_failed_body',
    });

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{
      userId: string;
      severity: string;
      title: string;
      description: string;
    }][])[0]?.[0];
    expect(arg?.userId).toBe('user-1');
    expect(arg?.severity).toBe('error');
    expect(arg?.title).toBe('notifications.sync_failed_title');
    expect(arg?.description).toBe('notifications.sync_failed_body');
  });

  it('passes actionLabel and actionUrl when provided', async () => {
    const { createNotification } = await import('../notifications.js');
    const mockDb = {} as never;

    await createNotification(mockDb, {
      userId: 'user-1',
      severity: 'warning',
      title: 'notifications.token_refresh_failure_title',
      description: 'notifications.token_refresh_failure_body',
      actionLabel: 'notifications.action_reconnect_account',
      actionUrl: '/accounts',
    });

    const arg = (mockInsertNotification.mock.calls as unknown as [{
      actionLabel: string | null;
      actionUrl: string | null;
    }][])[0]?.[0];
    expect(arg?.actionLabel).toBe('notifications.action_reconnect_account');
    expect(arg?.actionUrl).toBe('/accounts');
  });

  it('inserts null for actionLabel and actionUrl when not provided', async () => {
    const { createNotification } = await import('../notifications.js');
    const mockDb = {} as never;

    await createNotification(mockDb, {
      userId: 'user-1',
      severity: 'info',
      title: 'notifications.sync_failed_title',
      description: 'notifications.sync_failed_body',
    });

    const arg = (mockInsertNotification.mock.calls as unknown as [{
      actionLabel: string | null;
      actionUrl: string | null;
    }][])[0]?.[0];
    expect(arg?.actionLabel).toBeNull();
    expect(arg?.actionUrl).toBeNull();
  });

  it('serializes params to JSON when provided', async () => {
    const { createNotification } = await import('../notifications.js');
    const mockDb = {} as never;

    await createNotification(mockDb, {
      userId: 'user-1',
      severity: 'error',
      title: 'notifications.sync_failed_title',
      description: 'notifications.sync_failed_body',
      params: { mappingName: 'Personal → Work' },
    });

    const arg = (mockInsertNotification.mock.calls as unknown as [{
      params: string | null;
    }][])[0]?.[0];
    expect(arg?.params).toBe(JSON.stringify({ mappingName: 'Personal → Work' }));
  });

  it('stores null for params when not provided', async () => {
    const { createNotification } = await import('../notifications.js');
    const mockDb = {} as never;

    await createNotification(mockDb, {
      userId: 'user-1',
      severity: 'info',
      title: 'notifications.sync_failed_title',
      description: 'notifications.sync_failed_body',
    });

    const arg = (mockInsertNotification.mock.calls as unknown as [{
      params: string | null;
    }][])[0]?.[0];
    expect(arg?.params).toBeNull();
  });

  it('passes description to insertNotification unchanged (truncation is repository\'s responsibility)', async () => {
    const { createNotification } = await import('../notifications.js');
    const mockDb = {} as never;

    await createNotification(mockDb, {
      userId: 'user-1',
      severity: 'info',
      title: 'notifications.sync_failed_title',
      description: 'x'.repeat(600),
    });

    const arg = (mockInsertNotification.mock.calls as unknown as [{
      description: string;
    }][])[0]?.[0];
    // createNotification no longer truncates — the cap is enforced in
    // insertNotification (repository.ts write boundary) via NOTIFICATION_DESCRIPTION_MAX_LEN
    expect(arg?.description).toHaveLength(600);
  });
});

describe('notifyTokenRefreshFailure (Trigger 2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a token-refresh-failure notification with i18n keys and params', async () => {
    const { notifyTokenRefreshFailure } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined); // no existing notification

    await notifyTokenRefreshFailure({} as never, {
      userId: 'user-123',
      accountId: 'acc-1',
      provider: 'google',
      email: 'test@example.com',
    });

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{
      userId: string;
      severity: string;
      title: string;
      description: string;
      params: string | null;
      actionLabel: string | null;
      actionUrl: string | null;
    }][])[0]?.[0];
    expect(arg?.userId).toBe('user-123');
    expect(arg?.severity).toBe('error');
    expect(arg?.title).toBe('notifications.token_refresh_failure_title');
    expect(arg?.description).toBe('notifications.token_refresh_failure_body');
    expect(arg?.params).toBe(JSON.stringify({ provider: 'google', email: 'test@example.com', accountId: 'acc-1' }));
    expect(arg?.actionLabel).toBe('notifications.action_reconnect_account');
    expect(arg?.actionUrl).toBe('/accounts');
  });

  it('skips insertion if an unread notification already exists for the user+actionUrl', async () => {
    const { notifyTokenRefreshFailure } = await import('../notifications.js');
    // Simulate existing unread notification
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing-notif' });

    await notifyTokenRefreshFailure({} as never, {
      userId: 'user-123',
      accountId: 'acc-1',
      provider: 'google',
      email: 'test@example.com',
    });

    expect(mockInsertNotification).not.toHaveBeenCalled();
  });

  it('is non-fatal — resolves without throwing even if insertNotification throws', async () => {
    const { notifyTokenRefreshFailure } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);
    mockInsertNotification.mockRejectedValueOnce(new Error('DB write failed'));

    await expect(
      notifyTokenRefreshFailure({} as never, {
        userId: 'user-123',
        accountId: 'acc-1',
        provider: 'google',
        email: 'test@example.com',
      }),
    ).resolves.toBeUndefined();
  });
});

describe('notifyAccessRevoked (Trigger 3)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates an access-revoked notification with i18n keys and params', async () => {
    const { notifyAccessRevoked } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifyAccessRevoked({} as never, {
      userId: 'user-456',
      accountId: 'acc-2',
      provider: 'microsoft',
      email: 'user@work.com',
    });

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{
      userId: string;
      severity: string;
      title: string;
      description: string;
      params: string | null;
      actionLabel: string | null;
      actionUrl: string | null;
    }][])[0]?.[0];
    expect(arg?.userId).toBe('user-456');
    expect(arg?.severity).toBe('error');
    expect(arg?.title).toBe('notifications.access_revoked_title');
    expect(arg?.description).toBe('notifications.access_revoked_body');
    expect(arg?.params).toBe(JSON.stringify({ provider: 'microsoft', email: 'user@work.com', accountId: 'acc-2' }));
    expect(arg?.actionLabel).toBe('notifications.action_reconnect_account');
    expect(arg?.actionUrl).toBe('/accounts');
  });

  it('skips insertion if an unread notification already exists for the user+actionUrl', async () => {
    const { notifyAccessRevoked } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifyAccessRevoked({} as never, {
      userId: 'user-456',
      accountId: 'acc-2',
      provider: 'google',
      email: 'x@y.com',
    });

    expect(mockInsertNotification).not.toHaveBeenCalled();
  });

  it('is non-fatal — resolves without throwing even if insertNotification throws', async () => {
    const { notifyAccessRevoked } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);
    mockInsertNotification.mockRejectedValueOnce(new Error('DB write failed'));

    await expect(
      notifyAccessRevoked({} as never, {
        userId: 'user-456',
        accountId: 'acc-2',
        provider: 'google',
        email: 'test@example.com',
      }),
    ).resolves.toBeUndefined();
  });
});

describe('notifyPermissionLost (Trigger Q6)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a permission-lost notification with i18n keys and mappingId param', async () => {
    const { notifyPermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifyPermissionLost({} as never, 'user-789', 'mapping-abc');

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{
      userId: string;
      severity: string;
      title: string;
      description: string;
      params: string | null;
      actionLabel: string | null;
      actionUrl: string | null;
    }][])[0]?.[0];
    expect(arg?.userId).toBe('user-789');
    expect(arg?.severity).toBe('warning');
    expect(arg?.title).toBe('notifications.permission_lost_title');
    expect(arg?.description).toBe('notifications.permission_lost_body');
    expect(arg?.params).toBe(JSON.stringify({ mappingId: 'mapping-abc' }));
    expect(arg?.actionLabel).toBe('notifications.action_view_mappings');
    expect(arg?.actionUrl).toBe('/mappings?highlight=mapping-abc');
  });

  it('skips insertion if an unread notification already exists for the same mappingId', async () => {
    const { notifyPermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing-notif' });

    await notifyPermissionLost({} as never, 'user-789', 'mapping-abc');

    expect(mockInsertNotification).not.toHaveBeenCalled();
  });

  it('is non-fatal — resolves without throwing even if insertNotification throws', async () => {
    const { notifyPermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);
    mockInsertNotification.mockRejectedValueOnce(new Error('DB write failed'));

    await expect(notifyPermissionLost({} as never, 'user-789', 'mapping-abc')).resolves.toBeUndefined();
  });
});

describe('notifySourcePermissionLost', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a source-permission-lost notification with i18n keys and calendarName param', async () => {
    const { notifySourcePermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifySourcePermissionLost({} as never, 'user-111', 'mapping-xyz', 'Holidays');

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{
      userId: string;
      severity: string;
      title: string;
      description: string;
      params: string | null;
      actionLabel: string | null;
      actionUrl: string | null;
    }][])[0]?.[0];
    expect(arg?.userId).toBe('user-111');
    expect(arg?.severity).toBe('error');
    expect(arg?.title).toBe('notifications.source_permission_lost_title');
    expect(arg?.params).toBe(JSON.stringify({ calendarName: 'Holidays' }));
    expect(arg?.actionUrl).toBe('/mappings?highlight=mapping-xyz');
  });

  it('skips insertion if an unread notification already exists', async () => {
    const { notifySourcePermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifySourcePermissionLost({} as never, 'user-111', 'mapping-xyz', 'Holidays');

    expect(mockInsertNotification).not.toHaveBeenCalled();
    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  it('calls sendActionRequiredEmail on a genuine new insert', async () => {
    const { notifySourcePermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifySourcePermissionLost({} as never, 'user-111', 'mapping-xyz', 'Holidays');

    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
    const arg = (mockSendActionRequiredEmail.mock.calls as unknown as [unknown, {
      userId: string;
      type: string;
      actionUrl: string;
      params: Record<string, string>;
    }][])[0]?.[1];
    expect(arg?.userId).toBe('user-111');
    expect(arg?.type).toBe('source_permission_lost');
    expect(arg?.params).toEqual({ calendarName: 'Holidays' });
  });

  it('is non-fatal — resolves without throwing even if sendActionRequiredEmail throws', async () => {
    const { notifySourcePermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);
    mockSendActionRequiredEmail.mockRejectedValueOnce(new Error('email fail'));

    await expect(notifySourcePermissionLost({} as never, 'user-111', 'mapping-xyz', 'Holidays')).resolves.toBeUndefined();
  });
});

describe('notifySafetyThresholdTripped', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('creates a safety-threshold notification with i18n keys and params', async () => {
    const { notifySafetyThresholdTripped } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifySafetyThresholdTripped({} as never, 'user-222', 'mapping-abc', 60);

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{
      userId: string;
      severity: string;
      title: string;
      params: string | null;
      actionUrl: string | null;
    }][])[0]?.[0];
    expect(arg?.userId).toBe('user-222');
    expect(arg?.severity).toBe('warning');
    expect(arg?.title).toBe('notifications.safety_threshold_title');
    expect(arg?.params).toBe(JSON.stringify({ mappingId: 'mapping-abc', deltaDeletes: '60' }));
    expect(arg?.actionUrl).toBe('/mappings?highlight=mapping-abc');
  });

  it('skips insertion and email if an unread notification already exists', async () => {
    const { notifySafetyThresholdTripped } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifySafetyThresholdTripped({} as never, 'user-222', 'mapping-abc', 60);

    expect(mockInsertNotification).not.toHaveBeenCalled();
    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  it('calls sendActionRequiredEmail on a genuine new insert', async () => {
    const { notifySafetyThresholdTripped } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifySafetyThresholdTripped({} as never, 'user-222', 'mapping-abc', 60);

    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
    const arg = (mockSendActionRequiredEmail.mock.calls as unknown as [unknown, {
      userId: string;
      type: string;
      params: Record<string, string>;
    }][])[0]?.[1];
    expect(arg?.userId).toBe('user-222');
    expect(arg?.type).toBe('safety_threshold');
    expect(arg?.params).toEqual({ deltaDeletes: '60' });
  });

  it('is non-fatal — resolves without throwing even if sendActionRequiredEmail throws', async () => {
    const { notifySafetyThresholdTripped } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);
    mockSendActionRequiredEmail.mockRejectedValueOnce(new Error('email fail'));

    await expect(notifySafetyThresholdTripped({} as never, 'user-222', 'mapping-abc', 60)).resolves.toBeUndefined();
  });
});

describe('email wiring in notifyTokenRefreshFailure and notifyAccessRevoked', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('notifyTokenRefreshFailure calls sendActionRequiredEmail on new insert', async () => {
    const { notifyTokenRefreshFailure } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifyTokenRefreshFailure({} as never, {
      userId: 'user-1',
      accountId: 'acc-1',
      provider: 'google',
      email: 'a@b.com',
    });

    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
    const arg = (mockSendActionRequiredEmail.mock.calls as unknown as [unknown, {
      userId: string;
      type: string;
      actionUrl: string;
      params: Record<string, string>;
    }][])[0]?.[1];
    expect(arg?.type).toBe('account_disconnected');
    expect(arg?.actionUrl).toBe('/accounts');
    expect(arg?.params).toEqual({ provider: 'google', email: 'a@b.com' });
  });

  it('notifyTokenRefreshFailure does NOT call sendActionRequiredEmail when deduped', async () => {
    const { notifyTokenRefreshFailure } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifyTokenRefreshFailure({} as never, { userId: 'user-1', accountId: 'acc-1', provider: 'google', email: 'a@b.com' });

    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  it('notifyTokenRefreshFailure is non-fatal when sendActionRequiredEmail throws', async () => {
    const { notifyTokenRefreshFailure } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);
    mockSendActionRequiredEmail.mockRejectedValueOnce(new Error('email fail'));

    await expect(
      notifyTokenRefreshFailure({} as never, { userId: 'user-1', accountId: 'acc-1', provider: 'google', email: 'a@b.com' }),
    ).resolves.toBeUndefined();
  });

  it('notifyAccessRevoked calls sendActionRequiredEmail on new insert', async () => {
    const { notifyAccessRevoked } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifyAccessRevoked({} as never, {
      userId: 'user-2',
      accountId: 'acc-2',
      provider: 'microsoft',
      email: 'b@c.com',
    });

    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
    const arg = (mockSendActionRequiredEmail.mock.calls as unknown as [unknown, {
      type: string;
      params: Record<string, string>;
    }][])[0]?.[1];
    expect(arg?.type).toBe('access_revoked');
    expect(arg?.params).toEqual({ provider: 'microsoft', email: 'b@c.com' });
  });

  it('notifyAccessRevoked does NOT call sendActionRequiredEmail when deduped', async () => {
    const { notifyAccessRevoked } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifyAccessRevoked({} as never, { userId: 'user-2', accountId: 'acc-2', provider: 'google', email: 'b@c.com' });

    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  it('notifyPermissionLost calls sendActionRequiredEmail on new insert', async () => {
    const { notifyPermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);

    await notifyPermissionLost({} as never, 'user-3', 'mapping-q6');

    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
    const arg = (mockSendActionRequiredEmail.mock.calls as unknown as [unknown, {
      type: string;
      params: Record<string, string>;
    }][])[0]?.[1];
    expect(arg?.type).toBe('permission_lost');
    expect(arg?.params).toEqual({});
  });

  it('notifyPermissionLost does NOT call sendActionRequiredEmail when deduped', async () => {
    const { notifyPermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifyPermissionLost({} as never, 'user-3', 'mapping-q6');

    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  it('notifySourcePermissionLost does NOT call sendActionRequiredEmail when deduped', async () => {
    const { notifySourcePermissionLost } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifySourcePermissionLost({} as never, 'user-4', 'mapping-abc', 'Holidays');

    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  it('notifySafetyThresholdTripped does NOT call sendActionRequiredEmail when deduped', async () => {
    const { notifySafetyThresholdTripped } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce({ id: 'existing' });

    await notifySafetyThresholdTripped({} as never, 'user-5', 'mapping-xyz', 42);

    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  it('notifyTokenRefreshFailure persists the in-app notification even though the email send fails — the insert is not skipped', async () => {
    const { notifyTokenRefreshFailure } = await import('../notifications.js');
    mockGetUnreadNotificationForUser.mockResolvedValueOnce(undefined);
    mockSendActionRequiredEmail.mockRejectedValueOnce(new Error('redis down'));

    await notifyTokenRefreshFailure({} as never, {
      userId: 'user-6', accountId: 'acc-6', provider: 'google', email: 'f@g.com',
    });

    // The in-app row is inserted before the email attempt, so a failing email must not
    // prevent it from having already been committed.
    expect(mockInsertNotification).toHaveBeenCalledOnce();
    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
  });
});

describe('reconcileReauthNotifications', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAccountsNeedingReauth.mockResolvedValue([]);
    mockGetRecentNotificationForUser.mockResolvedValue(undefined);
    mockGetCooldownSeconds.mockReturnValue(86400);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // All tests in this describe pass redis: null — that exercises the documented fail-open
  // "proceed without a lock" path (see the dedicated lock describe below for the lock itself),
  // keeping these tests focused on the per-account dedup/notify logic.

  it('creates a notification for a needs_reauth account lacking one', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetAccountsNeedingReauth.mockResolvedValueOnce([
      { id: 'acc-1', userId: 'user-1', provider: 'google', email: 'a@b.com', status: 'needs_reauth' },
    ]);
    mockGetRecentNotificationForUser.mockResolvedValueOnce(undefined);

    await reconcileReauthNotifications({} as never, null);

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{ userId: string; actionUrl: string | null }][])[0]?.[0];
    expect(arg?.userId).toBe('user-1');
    expect(arg?.actionUrl).toBe('/accounts');
    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();

    // Dedup check uses the read-or-unread cooldown window, not the unread-only helper.
    expect(mockGetUnreadNotificationForUser).not.toHaveBeenCalled();
    expect(mockGetRecentNotificationForUser).toHaveBeenCalledWith('user-1', '/accounts', expect.any(Date));
    // Window is derived from getCooldownSeconds() (86400s = 24h in this test's mock), the same
    // source sendActionRequiredEmail's Redis cooldown reads — not a hardcoded duplicate constant.
    const since = (mockGetRecentNotificationForUser.mock.calls as unknown as [[string, string, Date]])[0][2];
    expect(Date.now() - since.getTime()).toBeCloseTo(24 * 60 * 60 * 1000, -3);
  });

  it('derives the dedup window from getCooldownSeconds() — a different cooldown produces a different window', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetCooldownSeconds.mockReturnValue(3600); // 1h override
    mockGetAccountsNeedingReauth.mockResolvedValueOnce([
      { id: 'acc-1', userId: 'user-1', provider: 'google', email: 'a@b.com', status: 'needs_reauth' },
    ]);

    await reconcileReauthNotifications({} as never, null);

    const since = (mockGetRecentNotificationForUser.mock.calls as unknown as [[string, string, Date]])[0][2];
    expect(Date.now() - since.getTime()).toBeCloseTo(60 * 60 * 1000, -3);
  });

  it('is idempotent — does nothing extra on a second run once a (still-unread) notification exists within the window', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    const account = { id: 'acc-1', userId: 'user-1', provider: 'google', email: 'a@b.com', status: 'needs_reauth' };
    mockGetAccountsNeedingReauth.mockResolvedValue([account]);

    // First run: no existing notification — inserts.
    mockGetRecentNotificationForUser.mockResolvedValueOnce(undefined);
    await reconcileReauthNotifications({} as never, null);
    expect(mockInsertNotification).toHaveBeenCalledOnce();

    // Second run: dedup guard now reports a recent notification — no-op.
    mockGetRecentNotificationForUser.mockResolvedValueOnce({ id: 'existing-notif', readAt: null });
    await reconcileReauthNotifications({} as never, null);
    expect(mockInsertNotification).toHaveBeenCalledOnce();
    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
  });

  it('does NOT create a second notification when a READ reauth notification exists within the window (no bell-badge spam)', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetAccountsNeedingReauth.mockResolvedValueOnce([
      { id: 'acc-1', userId: 'user-1', provider: 'google', email: 'a@b.com', status: 'needs_reauth' },
    ]);
    // User already read the notification, but the account is still needs_reauth.
    mockGetRecentNotificationForUser.mockResolvedValueOnce({ id: 'read-notif', readAt: new Date() });

    await reconcileReauthNotifications({} as never, null);

    expect(mockInsertNotification).not.toHaveBeenCalled();
    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });

  // Note: genuine `since`-boundary coverage lives in (a) the two tests above/below that inspect
  // the actual `since` value passed to getRecentNotificationForUser, and (b) repository.test.ts
  // (real gte-filtering against the in-memory store, including a row backdated just before the
  // cutoff). A prior version of this describe block had a test here claiming to exercise "aged
  // out of window" by mocking a fabricated "stale" row and asserting a tautological comparison
  // (`createdAt >= since` where createdAt was constructed as `since - 1000`, always false) — it
  // was byte-for-byte equivalent to "no notification exists" and proved nothing. Removed rather
  // than kept as misleading coverage.

  it('the reconcile path persists the in-app notification even though the email send fails', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetAccountsNeedingReauth.mockResolvedValueOnce([
      { id: 'acc-1', userId: 'user-1', provider: 'google', email: 'a@b.com', status: 'needs_reauth' },
    ]);
    mockGetRecentNotificationForUser.mockResolvedValueOnce(undefined);
    mockSendActionRequiredEmail.mockRejectedValueOnce(new Error('redis down'));

    await expect(reconcileReauthNotifications({} as never, null)).resolves.toBeUndefined();

    expect(mockInsertNotification).toHaveBeenCalledOnce();
    expect(mockSendActionRequiredEmail).toHaveBeenCalledOnce();
  });

  it('processes multiple needs_reauth accounts independently', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetAccountsNeedingReauth.mockResolvedValueOnce([
      { id: 'acc-1', userId: 'user-1', provider: 'google', email: 'a@b.com', status: 'needs_reauth' },
      { id: 'acc-2', userId: 'user-2', provider: 'microsoft', email: 'c@d.com', status: 'needs_reauth' },
    ]);
    mockGetRecentNotificationForUser.mockResolvedValue(undefined);

    await reconcileReauthNotifications({} as never, null);

    expect(mockInsertNotification).toHaveBeenCalledTimes(2);
  });

  it('fails open — never throws when the accounts query rejects', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetAccountsNeedingReauth.mockRejectedValueOnce(new Error('DB unavailable'));

    await expect(reconcileReauthNotifications({} as never, null)).resolves.toBeUndefined();

    expect(mockCaptureException).toHaveBeenCalledOnce();
    expect(mockInsertNotification).not.toHaveBeenCalled();
  });

  it('fails open per-account — a dedup-check failure for one account is logged + Sentry-reported and does not abort the sweep for the others', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetAccountsNeedingReauth.mockResolvedValueOnce([
      { id: 'acc-1', userId: 'user-1', provider: 'google', email: 'a@b.com', status: 'needs_reauth' },
      { id: 'acc-2', userId: 'user-2', provider: 'microsoft', email: 'c@d.com', status: 'needs_reauth' },
    ]);
    mockGetRecentNotificationForUser
      .mockRejectedValueOnce(new Error('DB blip for user-1'))
      .mockResolvedValueOnce(undefined);

    await expect(reconcileReauthNotifications({} as never, null)).resolves.toBeUndefined();

    // user-2 still gets notified even though user-1's dedup check failed.
    expect(mockInsertNotification).toHaveBeenCalledOnce();
    const arg = (mockInsertNotification.mock.calls as unknown as [{ userId: string }][])[0]?.[0];
    expect(arg?.userId).toBe('user-2');
    expect(mockCaptureException).toHaveBeenCalledOnce();
  });

  it('does nothing when no accounts need reauth', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    mockGetAccountsNeedingReauth.mockResolvedValueOnce([]);

    await reconcileReauthNotifications({} as never, null);

    expect(mockInsertNotification).not.toHaveBeenCalled();
    expect(mockSendActionRequiredEmail).not.toHaveBeenCalled();
  });
});

describe('reconcileReauthNotifications — sweep lock', () => {
  function makeMockRedis(setResult: string | null = 'OK') {
    return {
      set: vi.fn().mockResolvedValue(setResult),
      eval: vi.fn().mockResolvedValue(1),
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetAccountsNeedingReauth.mockResolvedValue([]);
    mockGetRecentNotificationForUser.mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('acquires the lock (SET NX PX), runs the sweep, then releases it via the compare-and-del eval', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    const redis = makeMockRedis('OK');

    await reconcileReauthNotifications({} as never, redis as never);

    expect(redis.set).toHaveBeenCalledWith('lock:reauth-reconcile', expect.any(String), 'PX', expect.any(Number), 'NX');
    expect(mockGetAccountsNeedingReauth).toHaveBeenCalledOnce();
    expect(redis.eval).toHaveBeenCalledOnce();
    const evalArgs = redis.eval.mock.calls[0] as unknown as [string, number, string, string];
    expect(evalArgs[2]).toBe('lock:reauth-reconcile');
    // Release token matches the token used to acquire the lock.
    const setArgs = redis.set.mock.calls[0] as unknown as [string, string, string, number, string];
    expect(evalArgs[3]).toBe(setArgs[1]);
  });

  it('skips the sweep entirely when another invocation already holds the lock', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    const redis = makeMockRedis(null); // SET NX fails — lock held elsewhere

    await reconcileReauthNotifications({} as never, redis as never);

    expect(mockGetAccountsNeedingReauth).not.toHaveBeenCalled();
    expect(redis.eval).not.toHaveBeenCalled(); // never acquired, so never released
  });

  it('proceeds without a lock (fail-open) when redis is null, and reports via Sentry.captureMessage', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');

    await reconcileReauthNotifications({} as never, null);

    expect(mockGetAccountsNeedingReauth).toHaveBeenCalledOnce();
    expect(mockCaptureMessage).toHaveBeenCalledWith(expect.stringContaining('redis null'), 'warning');
  });

  it('proceeds without a lock (fail-open) when lock acquisition throws, and reports via Sentry.captureException', async () => {
    const { reconcileReauthNotifications } = await import('../notifications.js');
    const redis = { set: vi.fn().mockRejectedValue(new Error('redis blip')), eval: vi.fn().mockResolvedValue(1) };

    await reconcileReauthNotifications({} as never, redis as never);

    expect(mockGetAccountsNeedingReauth).toHaveBeenCalledOnce();
    expect(mockCaptureException).toHaveBeenCalledOnce();
    // No token was acquired, so no release attempt.
    expect(redis.eval).not.toHaveBeenCalled();
  });
});
