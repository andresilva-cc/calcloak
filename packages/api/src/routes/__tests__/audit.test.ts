import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { signAccessToken } from '../../auth/jwt.js';
import { authMiddleware } from '../../middleware/auth.js';
import { ErrorCode } from '../../middleware/errorHandler.js';
import { adminAuditRouter } from '../admin/audit.js';

const VALID_JWT_SECRET = 'a'.repeat(32);
const ADMIN_ID = 'admin-user-id';
const USER_ID = 'regular-user-id';
const TARGET_USER_ID = 'target-user-id';

// ── DB mock helpers ───────────────────────────────────────────────────────────

type SelectChain = {
  select: ReturnType<typeof vi.fn>;
  from: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  orderBy: ReturnType<typeof vi.fn>;
  limit: ReturnType<typeof vi.fn>;
};

function makeSelectChain(rows: unknown[]): SelectChain {
  const chain: SelectChain = {
    select: vi.fn(),
    from: vi.fn(),
    where: vi.fn(),
    orderBy: vi.fn(),
    limit: vi.fn().mockResolvedValue(rows),
  };
  chain.select.mockReturnValue(chain);
  chain.from.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  chain.orderBy.mockReturnValue(chain);
  return chain;
}

type AppVariables = {
  db: unknown;
  user: { userId: string; role: string };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHono = Hono<any>;

function buildApp(db: unknown): AnyHono {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', authMiddleware);
  app.use('*', async (c, next) => {
    c.set('db', db);
    await next();
  });
  app.route('/', adminAuditRouter);
  return app;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GET /v1/admin/audit', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when no Authorization header is provided', async () => {
    const app = buildApp({});
    const res = await app.request('/');
    expect(res.status).toBe(401);
  });

  it('returns 400 when userId query parameter is absent', async () => {
    const chain = makeSelectChain([]);
    const db = { select: chain.select };
    const app = buildApp(db);

    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(400);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.VALIDATION_ERROR);
  });

  it('returns 403 when authenticated user has role "user" (not admin)', async () => {
    const chain = makeSelectChain([]);
    const db = { select: chain.select };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.FORBIDDEN);
  });

  it('returns 200 with events array for admin user', async () => {
    const fakeEvents = [
      { id: 'evt-1', userId: TARGET_USER_ID, eventType: 'login', occurredAt: new Date().toISOString() },
      { id: 'evt-2', userId: TARGET_USER_ID, eventType: 'logout', occurredAt: new Date().toISOString() },
    ];
    const chain = makeSelectChain(fakeEvents);
    const db = { select: chain.select };
    const app = buildApp(db);

    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request(`/?userId=${TARGET_USER_ID}`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { events: unknown[]; count: number };
    expect(body.events).toHaveLength(2);
    expect(body.count).toBe(2);
  });

  it('returns events ordered most-recent-first (calls orderBy desc)', async () => {
    const chain = makeSelectChain([]);
    const db = { select: chain.select };
    const app = buildApp(db);

    const token = await signAccessToken(ADMIN_ID, 'admin');
    await app.request(`/?userId=${TARGET_USER_ID}`, { headers: { Authorization: `Bearer ${token}` } });

    expect(chain.orderBy).toHaveBeenCalled();
  });

  it('returns empty array when no events found for user', async () => {
    const chain = makeSelectChain([]);
    const db = { select: chain.select };
    const app = buildApp(db);

    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request(`/?userId=nonexistent-user`, {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { events: unknown[]; count: number };
    expect(body.events).toHaveLength(0);
    expect(body.count).toBe(0);
  });
});
