import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { adminUsersRouter as AdminUsersRouter } from './users.js';
import { errorHandler } from '../../middleware/errorHandler.js';

// ── Module mocks ──────────────────────────────────────────────────────────────

vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
  getCurrentScope: vi.fn().mockReturnValue({ setUser: vi.fn() }),
}));

vi.mock('pino', () => ({
  default: vi.fn().mockReturnValue({
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  }),
}));

vi.mock('../../lib/clientIp.js', () => ({
  getClientIp: vi.fn().mockReturnValue('127.0.0.1'),
  getClientIpOrNull: vi.fn().mockReturnValue('127.0.0.1'),
}));

const mockAuditEvent = vi.fn().mockResolvedValue(undefined);

vi.mock('../../lib/audit.js', () => ({
  auditEvent: (...args: unknown[]): unknown => mockAuditEvent(...args),
  AuditEventType: {
    INVITE_REDEEMED: 'invite_redeemed',
    MAGIC_LINK_REQUESTED: 'magic_link_requested',
    MAGIC_LINK_VERIFIED: 'magic_link_verified',
    LOGIN_FAILED: 'login_failed',
    LOGOUT: 'logout',
    USER_DELETED: 'user_deleted',
    USER_DATA_EXPORTED: 'user_data_exported',
    OAUTH_CONNECTED: 'oauth_connected',
    OAUTH_DISCONNECTED: 'oauth_disconnected',
    ACCOUNT_REFRESHED: 'account_refreshed',
    ADMIN_USER_VIEWED: 'admin_user_viewed',
    ADMIN_USERS_LISTED: 'admin_users_listed',
    ADMIN_USER_APPROVED: 'admin_user_approved',
  },
}));

const mockSendEmail = vi.fn().mockResolvedValue(undefined);

vi.mock('@calcloak/shared/email', () => ({
  sendEmail: (...args: unknown[]): unknown => mockSendEmail(...args),
}));

// JWT mock — admin token → admin role; user token → user role
const mockVerifyAccessToken = vi.fn().mockResolvedValue({ userId: 'admin-1', role: 'admin' });

vi.mock('../../auth/jwt.js', () => ({
  verifyAccessToken: (...args: unknown[]): unknown => mockVerifyAccessToken(...args),
  signAccessToken: vi.fn().mockResolvedValue('signed-jwt'),
  TOKEN_ISSUER: 'calcloak-api',
}));

// ── Fixtures ──────────────────────────────────────────────────────────────────

const PENDING_USER = {
  id: 'user-pending',
  email: 'pending@example.com',
  locale: 'en-US',
  status: 'pending_invite',
};

const ACTIVE_USER = {
  id: 'user-active',
  email: 'active@example.com',
  locale: 'en-US',
  status: 'active',
};

// ── DB mock factory ───────────────────────────────────────────────────────────

/**
 * Build a mock DB whose approve path uses the atomic conditional UPDATE.
 * updateReturns: what db.update().set().where().returning() resolves to.
 * selectReturns: what the fallback db.select().from().where() resolves to.
 * listUsers: what db.select()…orderBy…offset resolves to for GET /.
 */
function makeMockDb(
  updateReturns: Array<{ id: string; email: string; locale: string | null }> | null = null,
  selectReturns: Array<typeof PENDING_USER | typeof ACTIVE_USER> = [],
  listUsers: Array<typeof PENDING_USER> = [],
) {
  // Pending user update mock — returns the updated rows (transition happened)
  const updateMock = vi.fn().mockImplementation(() => ({
    set: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        returning: vi.fn().mockResolvedValue(updateReturns ?? []),
      }),
    }),
  }));

  return {
    update: updateMock,
    select: vi.fn().mockImplementation(() => ({
      from: vi.fn().mockReturnValue({
        // fallback existence check (after update returns empty)
        where: vi.fn().mockResolvedValue(selectReturns),
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(listUsers),
          }),
        }),
      }),
    })),
    transaction: vi.fn(),
    _updateMock: updateMock,
  };
}

let router: typeof AdminUsersRouter;

type MockDb = ReturnType<typeof makeMockDb>;

function makeApp(db: MockDb, role = 'admin') {
  mockVerifyAccessToken.mockResolvedValue({ userId: 'admin-1', role });

  const app = new Hono<{ Variables: { db: MockDb; user: { userId: string; role: string } } }>();
  app.use('*', async (c, next) => {
    c.set('db', db as never);
    await next();
  });
  app.route('/v1/admin/users', router);
  app.onError(errorHandler);
  return app;
}

function authHeaders(token = 'admin-token'): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

// ── Test setup ────────────────────────────────────────────────────────────────

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  mockSendEmail.mockResolvedValue(undefined);
  mockAuditEvent.mockResolvedValue(undefined);
  vi.stubEnv('WEB_BASE_URL', 'https://app.example.com');
  ({ adminUsersRouter: router } = await import('./users.js'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

// ── GET /v1/admin/users — list filter ────────────────────────────────────────

describe('GET /v1/admin/users', () => {
  it('returns 403 for non-admin users', async () => {
    const db = makeMockDb();
    const app = makeApp(db, 'user');
    const res = await app.request('/v1/admin/users', { headers: authHeaders() });
    expect(res.status).toBe(403);
  });

  it('returns users list for admin in oldest-first order for status=pending_invite', async () => {
    const older = { ...PENDING_USER, id: 'u-older', email: 'older@example.com', createdAt: '2026-01-01T00:00:00Z', accountCount: 0, syncMappingCount: 0, displayName: null, role: 'user' };
    const newer = { ...PENDING_USER, id: 'u-newer', email: 'newer@example.com', createdAt: '2026-06-01T00:00:00Z', accountCount: 0, syncMappingCount: 0, displayName: null, role: 'user' };
    // Mock returns rows deliberately in DESC order; the route must pass asc() to orderBy.
    // If the route passed desc(), the DB would return newest-first — caught by response assertion.
    const descOrderedList = [newer, older];

    const capturedOrderByArgs: unknown[] = [];
    const orderByMock = vi.fn().mockImplementation((...args: unknown[]) => {
      capturedOrderByArgs.push(...args);
      return {
        limit: vi.fn().mockReturnValue({
          // Return rows in desc order; only an asc() call would produce oldest-first in reality
          offset: vi.fn().mockResolvedValue(descOrderedList),
        }),
      };
    });

    const db = {
      update: vi.fn(),
      select: vi.fn().mockImplementation(() => ({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            orderBy: orderByMock,
          }),
          orderBy: orderByMock,
        }),
      })),
      transaction: vi.fn(),
    };
    const app = makeApp(db as never);
    const res = await app.request('/v1/admin/users?status=pending_invite', { headers: authHeaders() });
    expect(res.status).toBe(200);

    // The route must have called orderBy with an asc() expression (not desc()).
    // Drizzle's asc() produces a SQL object whose queryChunks[2].value contains ' asc'.
    // If the route used desc(), the value would be ' desc' and this assertion fails.
    expect(capturedOrderByArgs.length).toBeGreaterThan(0);
    type SqlChunk = { value?: string[] };
    const orderByArg = capturedOrderByArgs[0] as { queryChunks?: SqlChunk[] };
    const chunks = orderByArg?.queryChunks ?? [];
    const hasAsc = chunks.some((chunk) => {
      const vals = chunk?.value ?? [];
      return vals.some(s => typeof s === 'string' && s.includes(' asc'));
    });
    expect(hasAsc).toBe(true);
  });
});

// ── POST /v1/admin/users/:id/approve ─────────────────────────────────────────

describe('POST /v1/admin/users/:id/approve', () => {
  it('returns 403 for non-admin', async () => {
    const db = makeMockDb();
    const app = makeApp(db, 'user');
    const res = await app.request('/v1/admin/users/user-pending/approve', {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(res.status).toBe(403);
  });

  it('returns 404 for non-existent user (update returns empty, select returns empty)', async () => {
    // update: no rows matched (user doesn't exist)
    // select fallback: also empty
    const db = makeMockDb([], []);
    const app = makeApp(db);
    const res = await app.request('/v1/admin/users/no-such-user/approve', {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(res.status).toBe(404);
  });

  it('transitions the TARGET user (not admin) pending_invite → active and fires approval email', async () => {
    const transitionedRow = { id: 'user-pending', email: PENDING_USER.email, locale: PENDING_USER.locale };
    // update returns the transitioned row — confirms it's the target id
    const db = makeMockDb([transitionedRow], []);
    const app = makeApp(db);
    const res = await app.request('/v1/admin/users/user-pending/approve', {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);

    const body = await res.json() as { user: { id: string; status: string } };
    expect(body.user.status).toBe('active');
    // Response carries the target id, not the admin id
    expect(body.user.id).toBe('user-pending');

    // update was called
    expect(db._updateMock).toHaveBeenCalled();

    // approval email was fired exactly once
    expect(mockSendEmail).toHaveBeenCalledTimes(1);

    // audit was called with ADMIN_USER_APPROVED
    expect(mockAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ eventType: 'admin_user_approved' }),
      expect.anything(),
    );
  });

  it('already-active user is idempotent no-op (update returns empty, select returns active user, no email)', async () => {
    // update: no rows (already active — WHERE status='pending_invite' didn't match)
    // select: returns the active user
    const db = makeMockDb([], [ACTIVE_USER]);
    const app = makeApp(db);
    const res = await app.request('/v1/admin/users/user-active/approve', {
      method: 'POST',
      headers: authHeaders(),
    });
    expect(res.status).toBe(200);

    // No email
    expect(mockSendEmail).not.toHaveBeenCalled();
  });
});
