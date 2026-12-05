import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { signAccessToken } from '../../auth/jwt.js';
import { authMiddleware } from '../../middleware/auth.js';
import { redMetricsMiddleware } from '../../middleware/redMetrics.js';
import { ErrorCode } from '../../middleware/errorHandler.js';
import { _resetMetrics, getSnapshot } from '../../lib/metrics.js';
import { adminMetricsRouter } from '../admin/metrics.js';

// ── App factory ───────────────────────────────────────────────────────────────

type AppVariables = {
  db: unknown;
  user: { userId: string; role: string };
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyHono = Hono<any>;

function buildMetricsApp(): AnyHono {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', authMiddleware);
  app.route('/', adminMetricsRouter);
  return app;
}

function buildApiWithMetrics(): AnyHono {
  const app = new Hono<{ Variables: AppVariables }>();
  app.use('*', redMetricsMiddleware);
  app.get('/v1/users/:id', c => c.json({ id: c.req.param('id') }));
  app.get('/v1/health', c => c.json({ ok: true }));
  app.get('/v1/broken', () => {
    throw new Error('boom');
  });
  app.onError((_err, c) => c.json({ error: 'internal' }, 500));
  return app;
}

const VALID_JWT_SECRET = 'a'.repeat(32);
const ADMIN_ID = 'admin-user-id';
const USER_ID = 'regular-user-id';

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('RED metrics middleware', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    _resetMetrics();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetMetrics();
  });

  it('increments counter for a successful request', async () => {
    const app = buildApiWithMetrics();
    await app.request('/v1/health');

    const snapshot = getSnapshot();
    const entry = snapshot.requests.find(r => r.route === '/v1/health' && r.method === 'GET' && r.status === 200);
    expect(entry).toBeDefined();
    expect(entry?.count).toBe(1);
  });

  it('increments counter for a 500 error request', async () => {
    const app = buildApiWithMetrics();
    await app.request('/v1/broken');

    const snapshot = getSnapshot();
    const entry = snapshot.requests.find(r => r.route === '/v1/broken' && r.status === 500);
    expect(entry).toBeDefined();
    expect(entry?.count).toBe(1);
  });

  it('uses route PATTERN not raw path — parameterised ids do not create new labels', async () => {
    const app = buildApiWithMetrics();
    await app.request('/v1/users/user-abc-123');
    await app.request('/v1/users/user-xyz-456');

    const snapshot = getSnapshot();
    // Both requests must collapse into the same /v1/users/:id entry
    const entries = snapshot.requests.filter(r => r.method === 'GET' && r.status === 200);
    const userEntry = entries.find(r => r.route === '/v1/users/:id');
    expect(userEntry).toBeDefined();
    expect(userEntry?.count).toBe(2);
    // No entry with a raw id in the route label
    const rawIdEntry = entries.find(r => r.route.includes('user-abc-123') || r.route.includes('user-xyz-456'));
    expect(rawIdEntry).toBeUndefined();
  });

  it('records duration for a request', async () => {
    const app = buildApiWithMetrics();
    await app.request('/v1/health');

    const snapshot = getSnapshot();
    const dur = snapshot.durations.find(d => d.route === '/v1/health' && d.method === 'GET');
    expect(dur).toBeDefined();
    expect(dur?.count).toBe(1);
    expect(typeof dur?.p50).toBe('number');
    expect(typeof dur?.p95).toBe('number');
    expect(typeof dur?.max).toBe('number');
  });

  it('accumulates counts across multiple requests', async () => {
    const app = buildApiWithMetrics();
    await app.request('/v1/health');
    await app.request('/v1/health');
    await app.request('/v1/health');

    const snapshot = getSnapshot();
    const entry = snapshot.requests.find(r => r.route === '/v1/health' && r.status === 200);
    expect(entry?.count).toBe(3);

    const dur = snapshot.durations.find(d => d.route === '/v1/health');
    expect(dur?.count).toBe(3);
  });

  it('records UNMATCHED label (not raw path) for a request to an unknown route containing an id', async () => {
    const uuid = '550e8400-e29b-41d4-a716-446655440000';
    const app = buildApiWithMetrics();
    await app.request(`/v1/nope/${uuid}`);

    const snapshot = getSnapshot();
    // Must have an UNMATCHED entry
    const unmatchedEntry = snapshot.requests.find(r => r.route === 'UNMATCHED');
    expect(unmatchedEntry).toBeDefined();
    // Must NOT have any entry containing the raw uuid
    const rawEntry = snapshot.requests.find(r => r.route.includes(uuid));
    expect(rawEntry).toBeUndefined();
  });
});

describe('GET /v1/admin/metrics', () => {
  beforeEach(() => {
    vi.stubEnv('JWT_SECRET', VALID_JWT_SECRET);
    _resetMetrics();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    _resetMetrics();
  });

  it('returns 401 when no Authorization header is provided', async () => {
    const app = buildMetricsApp();
    const res = await app.request('/');
    expect(res.status).toBe(401);
  });

  it('returns 403 when authenticated user has role "user" (not admin)', async () => {
    const app = buildMetricsApp();
    const token = await signAccessToken(USER_ID, 'user');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(403);
    const body = await res.json() as { error: { code: string } };
    expect(body.error.code).toBe(ErrorCode.FORBIDDEN);
  });

  it('returns 200 with metrics snapshot for admin user', async () => {
    const app = buildMetricsApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as { requests: unknown[]; durations: unknown[]; capturedAt: string };
    expect(Array.isArray(body.requests)).toBe(true);
    expect(Array.isArray(body.durations)).toBe(true);
    expect(typeof body.capturedAt).toBe('string');
    expect(Number.isNaN(new Date(body.capturedAt).getTime())).toBe(false);
  });

  it('snapshot reflects counters recorded by the middleware', async () => {
    // Record a counter directly via the metrics lib to keep this test isolated
    const { incrementCounter, recordDuration } = await import('../../lib/metrics.js');
    incrementCounter('/v1/test', 'GET', 200);
    incrementCounter('/v1/test', 'GET', 200);
    recordDuration('/v1/test', 'GET', 42);

    const app = buildMetricsApp();
    const token = await signAccessToken(ADMIN_ID, 'admin');
    const res = await app.request('/', {
      headers: { Authorization: `Bearer ${token}` },
    });

    expect(res.status).toBe(200);
    const body = await res.json() as {
      requests: Array<{ route: string; method: string; status: number; count: number }>;
      durations: Array<{ route: string; method: string; count: number; p50: number }>;
    };

    const reqEntry = body.requests.find(r => r.route === '/v1/test' && r.method === 'GET' && r.status === 200);
    expect(reqEntry?.count).toBe(2);

    const durEntry = body.durations.find(d => d.route === '/v1/test' && d.method === 'GET');
    expect(durEntry?.count).toBe(1);
    expect(durEntry?.p50).toBe(42);
  });
});
