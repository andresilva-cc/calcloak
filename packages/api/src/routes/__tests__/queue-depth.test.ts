import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// vi.mock factories are hoisted — use inline vi.fn() rather than const references.

vi.mock('bullmq', () => ({
  Queue: vi.fn(() => ({
    getJobCounts: vi.fn().mockResolvedValue({
      waiting: 2,
      active: 1,
      delayed: 0,
      failed: 0,
      completed: 5,
    }),
    on: vi.fn(),
  })),
}));

vi.mock('@calcloak/shared/redis', () => ({
  getBullmqConnection: vi.fn(() => ({})),
}));

import { Queue } from 'bullmq';

import { signAccessToken } from '../../auth/jwt.js';
import { authMiddleware } from '../../middleware/auth.js';
import { ErrorCode } from '../../middleware/errorHandler.js';

import { ALL_QUEUE_NAMES } from '@calcloak/engine/sync/queue';
import { _resetQueueHandles, adminQueueDepthRouter } from '../admin/queue-depth.js';

// ── App factory ───────────────────────────────────────────────────────────────

type AppVariables = {
  db: unknown;
  user: { userId: string; role: string };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHono = Hono<any>;

function buildApp(): AnyHono {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', authMiddleware);
  app.route('/', adminQueueDepthRouter);
  return app;
}

const VALID_JWT_SECRET = 'a'.repeat(32);
const ADMIN_ID = 'admin-user-id';
const USER_ID = 'regular-user-id';

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('GET /v1/admin/queue-depth', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379');
    _resetQueueHandles();
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue({
        waiting: 2,
        active: 1,
        delayed: 0,
        failed: 0,
        completed: 5,
      }),
      on: vi.fn(),
    }) as never);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    _resetQueueHandles();
  });

  it('returns 401 when no Authorization header is provided', async () => {
    const app = buildApp();
    const res = await app.request('/');
    expect(res.status).toBe(401);
  });

  it('returns 403 when authenticated user has role "user" (not admin)', async () => {
    const app = buildApp();
    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.FORBIDDEN);
  });

  it('returns 200 with queue snapshot for admin user', async () => {
    const app = buildApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { queues: unknown[]; capturedAt: string };
    expect(body.queues).toHaveLength(ALL_QUEUE_NAMES.length);
    expect(Number.isNaN(new Date(body.capturedAt).getTime())).toBe(false);
  });

  it('each queue entry contains the expected shape with correct counts', async () => {
    const app = buildApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    const body = await res.json() as {
      queues: Array<{ name: string; waiting: number; active: number; delayed: number; failed: number; completed: number }>;
    };

    for (const entry of body.queues) {
      expect(entry).toMatchObject({
        waiting: 2,
        active: 1,
        delayed: 0,
        failed: 0,
        completed: 5,
      });
      expect(typeof entry.name).toBe('string');
    }

    const names = body.queues.map(q => q.name);
    for (const name of ALL_QUEUE_NAMES) {
      expect(names).toContain(name);
    }
  });

  it('returns queues in the same order as ALL_QUEUE_NAMES', async () => {
    const app = buildApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    const body = await res.json() as { queues: Array<{ name: string }> };
    const names = body.queues.map(q => q.name);
    expect(names).toEqual([...ALL_QUEUE_NAMES]);
  });

  it('defaults missing count fields to 0 when getJobCounts returns empty object', async () => {
    _resetQueueHandles();
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockResolvedValue({}),
      on: vi.fn(),
    }) as never);

    const app = buildApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      queues: Array<{ waiting: number; active: number; delayed: number; failed: number }>;
    };
    for (const entry of body.queues) {
      expect(entry.waiting).toBe(0);
      expect(entry.active).toBe(0);
      expect(entry.delayed).toBe(0);
      expect(entry.failed).toBe(0);
    }
  });

  // Regression guard: without an 'error' listener, a transient Redis
  // reconnect forwarded through a Queue's internal connection has no listener to catch it,
  // which crashes the process. Asserts the shared withErrorHandler wiring stays in place even
  // if a future refactor stops routing queue construction through it.
  it('registers an error listener on every queue handle', async () => {
    _resetQueueHandles();
    const onMocks: ReturnType<typeof vi.fn>[] = [];
    vi.mocked(Queue).mockImplementation(() => {
      const onFn = vi.fn();
      onMocks.push(onFn);
      return {
        getJobCounts: vi.fn().mockResolvedValue({ waiting: 0, active: 0, delayed: 0, failed: 0, completed: 0 }),
        on: onFn,
      } as never;
    });

    const app = buildApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    await app.request('/', { headers: { Authorization: `Bearer ${token}` } });

    expect(onMocks).toHaveLength(ALL_QUEUE_NAMES.length);
    for (const onFn of onMocks) {
      expect(onFn).toHaveBeenCalledWith('error', expect.any(Function));
    }
  });

  it('returns structured 503 error envelope when getJobCounts rejects', async () => {
    _resetQueueHandles();
    vi.mocked(Queue).mockImplementation(() => ({
      getJobCounts: vi.fn().mockRejectedValue(new Error('Redis blip')),
      on: vi.fn(),
    }) as never);

    const app = buildApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(503);
    const body = await res.json() as { error: { code: string; status: number; message: string } };
    expect(body.error.code).toBe(ErrorCode.INTERNAL_ERROR);
    expect(body.error.status).toBe(503);
    expect(typeof body.error.message).toBe('string');
  });
});

describe('ALL_QUEUE_NAMES registry (API side)', () => {
  it('contains no duplicate queue names', () => {
    const unique = new Set(ALL_QUEUE_NAMES);
    expect(unique.size).toBe(ALL_QUEUE_NAMES.length);
  });

  it('contains exactly the expected set of queue names', () => {
    const expected = new Set([
      'sync',
      'window-refresh',
      'subscribed-sync',
      'cleanup-sync-history',
      'cleanup-notifications',
      'cleanup-audit-events',
      'cleanup-sessions',
      'webhook-renew',
      'webhook-subscribe',
      'cleanup-mapping',
      'reset-mapping',
      'repoint-mapping',
      'cleanup-account',
      'webhook-reauthorize',
      'calendar-refresh',
      'needs-reauth-gauge',
    ]);
    expect(new Set(ALL_QUEUE_NAMES)).toEqual(expected);
  });
});
