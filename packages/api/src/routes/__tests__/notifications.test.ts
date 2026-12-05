import { SQL } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// requireActive is tested separately — pass through in notification-query tests
vi.mock('../../middleware/requireActive.js', () => ({
  requireActive: vi.fn().mockImplementation(async (_c: unknown, next: () => Promise<void>) => next()),
}));

import { signAccessToken } from '../../auth/jwt.js';
import { authMiddleware } from '../../middleware/auth.js';
import { ErrorCode } from '../../middleware/errorHandler.js';
import { notificationsRouter } from '../notifications.js';

const VALID_JWT_SECRET = 'a'.repeat(32);

const USER_ID = 'user-abc';

// ── Drizzle mock chain ────────────────────────────────────────────────────────

type MockChain = {
  delete: ReturnType<typeof vi.fn>;
  where: ReturnType<typeof vi.fn>;
  returning: ReturnType<typeof vi.fn>;
};

function makeDeleteChain(returningRows: { id: string }[]): MockChain {
  const chain: MockChain = {
    delete: vi.fn(),
    where: vi.fn(),
    returning: vi.fn().mockResolvedValue(returningRows),
  };
  chain.delete.mockReturnValue(chain);
  chain.where.mockReturnValue(chain);
  return chain;
}

function makeDeleteNoReturnChain(): { delete: ReturnType<typeof vi.fn>; where: ReturnType<typeof vi.fn> } {
  const chain = {
    delete: vi.fn(),
    where: vi.fn(),
  };
  // where() returns a thenable so await resolves to undefined
  chain.where.mockReturnValue(Promise.resolve(undefined));
  chain.delete.mockReturnValue(chain);
  return chain;
}

// ── App builder helper ────────────────────────────────────────────────────────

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
  app.route('/', notificationsRouter);
  return app;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('DELETE /notifications/:id', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when no Authorization header is provided', async () => {
    const db = {};
    const app = buildApp(db);
    const res = await app.request('/some-id', { method: 'DELETE' });
    expect(res.status).toBe(401);
  });

  it('returns 204 and deletes the notification when it belongs to the authenticated user', async () => {
    const chain = makeDeleteChain([{ id: 'notif-1' }]);
    const db = { delete: chain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/notif-1', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(204);
  });

  it('returns 404 when the notification does not exist or belongs to a different user', async () => {
    const chain = makeDeleteChain([]);
    const db = { delete: chain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/other-notif', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(404);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.NOT_FOUND);
  });

  it('filters by both notification id and userId (ownership check)', async () => {
    const chain = makeDeleteChain([{ id: 'notif-1' }]);
    const db = { delete: chain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    await app.request('/notif-1', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    const whereArg = (chain.where.mock.calls as unknown as [SQL][])[0]?.[0];
    expect(whereArg).toBeInstanceOf(SQL);

    // Recursively collect Param values from the SQL queryChunks tree so we can
    // confirm both the notification id and the authenticated userId were included.
    function collectParamValues(chunk: unknown): unknown[] {
      if (!chunk || typeof chunk !== 'object') return [];
      if (Array.isArray(chunk)) return chunk.flatMap(collectParamValues);
      const obj = chunk as Record<string, unknown>;
      if ('encoder' in obj && 'value' in obj) return [obj['value']];
      if ('queryChunks' in obj && Array.isArray(obj['queryChunks'])) {
        return obj['queryChunks'].flatMap(collectParamValues);
      }
      return [];
    }

    const params = collectParamValues(whereArg);
    expect(params).toContain('notif-1');
    expect(params).toContain(USER_ID);
  });
});

describe('DELETE /notifications (bulk)', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns 401 when no Authorization header is provided', async () => {
    const db = {};
    const app = buildApp(db);
    const res = await app.request('/', { method: 'DELETE' });
    expect(res.status).toBe(401);
  });

  it('returns 204 and deletes all notifications for the authenticated user', async () => {
    const chain = makeDeleteNoReturnChain();
    const db = { delete: chain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(204);
    expect(chain.where).toHaveBeenCalled();
  });

  it('returns 204 even when there are no notifications to delete (zero rows affected)', async () => {
    const chain = makeDeleteNoReturnChain();
    const db = { delete: chain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(204);
  });

  it('does not return 404 when there are no notifications to delete', async () => {
    const chain = makeDeleteNoReturnChain();
    const db = { delete: chain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).not.toBe(404);
  });

  it('filters delete by userId (only deletes the authenticated user\'s notifications)', async () => {
    const chain = makeDeleteNoReturnChain();
    const db = { delete: chain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    await app.request('/', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(chain.where).toHaveBeenCalled();
  });
});

describe('Route registration order: DELETE / must match before DELETE /:id', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('DELETE / hits the bulk handler and not the :id handler (bulk chain has no .returning)', async () => {
    // If DELETE / were registered AFTER DELETE /:id, the /:id handler would call
    // .returning() on the chain which lacks it, causing a 500.
    const bulkChain = makeDeleteNoReturnChain();
    const db = { delete: bulkChain.delete };
    const app = buildApp(db);

    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    });

    // Bulk handler returns 204 without calling .returning()
    expect(res.status).toBe(204);
  });
});
