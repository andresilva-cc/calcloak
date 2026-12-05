import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { NotificationsListResponse } from '@calcloak/shared/types';

// Mock @calcloak/shared/crypto (load-time env requirement)
vi.mock('@calcloak/shared/crypto', () => ({
  encrypt: vi.fn().mockImplementation((s: string) => `encrypted:${s}`),
  decrypt: vi.fn().mockImplementation((s: string) => s.replace('encrypted:', '')),
}));

// requireActive is tested separately — pass through in notification-query tests
vi.mock('../middleware/requireActive.js', () => ({
  requireActive: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}));

// Mock verifyAccessToken (used by authMiddleware)
vi.mock('../auth/jwt.js', () => ({
  signAccessToken: vi.fn().mockResolvedValue('signed-jwt-token'),
  verifyAccessToken: vi.fn().mockResolvedValue({ userId: 'user-123', role: 'user' }),
}));

const VALID_JWT_SECRET = 'a'.repeat(32);
const FAKE_TOKEN = 'Bearer fake-valid-token';

const notificationUnread = {
  id: 'notif-1',
  userId: 'user-123',
  severity: 'error',
  title: 'notifications.token_refresh_failure_title',
  description: 'notifications.token_refresh_failure_body',
  actionLabel: 'notifications.action_reconnect_account',
  actionUrl: '/accounts',
  params: JSON.stringify({ provider: 'Google', email: 'user@example.com' }),
  readAt: null,
  createdAt: new Date('2026-03-15T10:00:00Z'),
};

const notificationRead = {
  id: 'notif-2',
  userId: 'user-123',
  severity: 'warning',
  title: 'notifications.sync_failed_title',
  description: 'notifications.sync_failed_body',
  actionLabel: null,
  actionUrl: null,
  params: null,
  readAt: new Date('2026-03-14T09:00:00Z'),
  createdAt: new Date('2026-03-14T08:00:00Z'),
};

// Default chain matches the list query shape (.from().where().orderBy().limit()).
// The count query uses a shorter chain (.from().where()) — tests hitting GET with
// auth must supply a custom `select` override to avoid mismatched chain depth.
function makeMockDb(overrides: Record<string, unknown> = {}) {
  return {
    select: vi.fn().mockReturnValue({
      from: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          orderBy: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([notificationUnread, notificationRead]),
          }),
        }),
      }),
    }),
    update: vi.fn().mockReturnValue({
      set: vi.fn().mockReturnValue({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([notificationUnread]),
        }),
      }),
    }),
    ...overrides,
  };
}

async function makeApp(mockDb: ReturnType<typeof makeMockDb>) {
  const { notificationsRouter } = await import('./notifications.js');
  const app = new Hono<{ Variables: { db: typeof mockDb; user: { userId: string; role: string } } }>();
  app.use('*', async (c, next) => {
    c.set('db', mockDb as never);
    await next();
  });
  app.route('/v1/notifications', notificationsRouter);
  return app;
}

// ─── GET /v1/notifications ─────────────────────────────────────────────────

describe('GET /v1/notifications', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications');

    expect(res.status).toBe(401);
  });

  it('returns all notifications for the authenticated user, newest first', async () => {
    const rows = [notificationUnread, notificationRead];
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 1 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(Array.isArray(body['notifications'])).toBe(true);
    const notifs = body['notifications'] as unknown[];
    expect(notifs).toHaveLength(2);
    const first = notifs[0] as Record<string, unknown>;
    expect(first['id']).toBe('notif-1');
    expect(first['severity']).toBe('error');
    expect(first['title']).toBe('notifications.token_refresh_failure_title');
    expect(first['description']).toBe('notifications.token_refresh_failure_body');
    expect(first['actionLabel']).toBe('notifications.action_reconnect_account');
    expect(first['actionUrl']).toBe('/accounts');
    expect(first['params']).toEqual({ provider: 'Google', email: 'user@example.com' });
    expect(first['readAt']).toBeNull();
    expect(first['createdAt']).toBeDefined();
  });

  it('always includes unreadCount in the response', async () => {
    const rows = [notificationUnread, notificationRead];
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 1 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    expect(typeof body['unreadCount']).toBe('number');
    expect(body['unreadCount']).toBe(1);
  });

  it('returns only unread notifications when ?unread=true', async () => {
    const rows = [notificationUnread];
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 1 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications?unread=true', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as Record<string, unknown>;
    const notifs = body['notifications'] as unknown[];
    expect(notifs).toHaveLength(1);
    const first = notifs[0] as Record<string, unknown>;
    expect(first['id']).toBe('notif-1');
    expect(first['readAt']).toBeNull();
  });

  it('returns unreadCount even when ?unread=true filter is applied', async () => {
    const rows = [notificationUnread];
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 1 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications?unread=true', {
      headers: { Authorization: FAKE_TOKEN },
    });

    const body = await res.json() as Record<string, unknown>;
    expect(typeof body['unreadCount']).toBe('number');
  });
});

// ─── PATCH /v1/notifications/:id/read ─────────────────────────────────────

describe('PATCH /v1/notifications/:id/read', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications/notif-1/read', {
      method: 'PATCH',
    });

    expect(res.status).toBe(401);
  });

  it('sets read_at and returns 204 for a notification belonging to the user', async () => {
    const updatedNotif = { ...notificationUnread, readAt: new Date() };
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([updatedNotif]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications/notif-1/read', {
      method: 'PATCH',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(204);
  });

  it('returns 404 when the notification belongs to a different user', async () => {
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([]),
          }),
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications/notif-other/read', {
      method: 'PATCH',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(404);
  });
});

// ─── POST /v1/notifications/read-all ──────────────────────────────────────

describe('POST /v1/notifications/read-all', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when not authenticated', async () => {
    const mockDb = makeMockDb();
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications/read-all', {
      method: 'POST',
    });

    expect(res.status).toBe(401);
  });

  it('marks all unread notifications as read and returns 204', async () => {
    const updateWhereMock = vi.fn().mockResolvedValue(undefined);
    const mockDb = makeMockDb({
      update: vi.fn().mockReturnValue({
        set: vi.fn().mockReturnValue({
          where: updateWhereMock,
        }),
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications/read-all', {
      method: 'POST',
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(204);
    expect(updateWhereMock).toHaveBeenCalledOnce();
  });
});

// ─── Contract tests: GET /v1/notifications response shape ─────────────────

describe('GET /v1/notifications — contract', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('response matches NotificationsListResponse shape with string timestamps', async () => {
    const rows = [notificationUnread];
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 1 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as NotificationsListResponse;
    expect(Array.isArray(body.notifications)).toBe(true);
    expect(typeof body.unreadCount).toBe('number');
    expect(typeof body.hasMore).toBe('boolean');
    expect(typeof body.offset).toBe('number');
    const notif = body.notifications[0];
    expect(notif).toBeDefined();
    expect(typeof notif?.id).toBe('string');
    expect(typeof notif?.severity).toBe('string');
    expect(typeof notif?.title).toBe('string');
    expect(typeof notif?.description).toBe('string');
    expect(notif?.params === null || typeof notif?.params === 'object').toBe(true);
    expect(notif?.readAt === null || typeof notif?.readAt === 'string').toBe(true);
    expect(typeof notif?.createdAt).toBe('string');
  });

  it('hasMore is true when more than 50 notifications exist', async () => {
    // Return 51 rows to trigger hasMore=true
    const rows = Array.from({ length: 51 }, (_, i) => ({
      ...notificationUnread,
      id: `notif-${i}`,
    }));
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 51 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as NotificationsListResponse;
    expect(body.hasMore).toBe(true);
    expect(body.notifications).toHaveLength(50);
  });

  it('offset pagination returns the correct page', async () => {
    const rows = [notificationRead];
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 0 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications?offset=50', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as NotificationsListResponse;
    expect(body.offset).toBe(50);
    expect(body.hasMore).toBe(false);
    const notif = body.notifications[0] as unknown as Record<string, unknown>;
    expect(notif?.['id']).toBe('notif-2');
  });

  it('truncates description to 500 chars in the DTO response', async () => {
    const longDescription = 'x'.repeat(600);
    const rowWithLongDesc = {
      ...notificationUnread,
      description: longDescription,
    };
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue([rowWithLongDesc]),
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 1 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    const res = await app.request('/v1/notifications', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as NotificationsListResponse;
    const notif = body.notifications[0];
    expect(notif?.description).toHaveLength(500);
  });

  it('calls .limit() with NOTIFICATIONS_PAGE_LIMIT + 1 (51) to detect hasMore without a count query', async () => {
    // NOTIFICATIONS_PAGE_LIMIT = 50; handler fetches 51 rows to detect hasMore
    const limitMock = vi.fn().mockReturnValue({
      offset: vi.fn().mockResolvedValue([notificationUnread]),
    });
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: limitMock,
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 1 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    await app.request('/v1/notifications', {
      headers: { Authorization: FAKE_TOKEN },
    });

    // 50 + 1 = 51
    expect(limitMock).toHaveBeenCalledWith(51);
  });

  it('clamps offset to 10_000 to prevent deep index scans (security)', async () => {
    const offsetMock = vi.fn().mockResolvedValue([]);
    const chain = {
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: offsetMock,
          }),
        }),
      }),
    };
    const countChain = {
      where: vi.fn().mockResolvedValue([{ count: 0 }]),
    };
    let callCount = 0;
    const mockDb = makeMockDb({
      select: vi.fn().mockImplementation(() => {
        callCount++;
        return {
          from: vi.fn().mockReturnValue(callCount === 1 ? chain : countChain),
        };
      }),
    });
    const app = await makeApp(mockDb);

    await app.request('/v1/notifications?offset=9999999', {
      headers: { Authorization: FAKE_TOKEN },
    });

    expect(offsetMock).toHaveBeenCalledWith(10_000);
  });
});
