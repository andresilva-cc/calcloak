import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/node', () => ({
  addBreadcrumb: vi.fn(),
}));

vi.mock('../../lib/logger.js', () => ({
  logger: {
    child: vi.fn().mockReturnValue({ info: vi.fn(), error: vi.fn(), warn: vi.fn() }),
    info: vi.fn(),
    error: vi.fn(),
    warn: vi.fn(),
  },
}));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// A strictly-valid UUID v4: version nibble = 4, variant nibble ∈ [89ab]
const VALID_V4 = '550e8400-e29b-4f41-a716-446655440000';

// A UUID v1 (version nibble = 1): must be REJECTED by the middleware regex gate.
const UUID_V1 = '550e8400-e29b-11d4-a716-446655440000';

async function makeApp() {
  const { requestIdMiddleware } = await import('../requestId.js');
  const app = new Hono<{ Variables: { requestId: string; logger: unknown } }>();
  app.use('*', requestIdMiddleware);
  app.get('/test', (c) => {
    return c.json({ requestId: c.get('requestId') });
  });
  return app;
}

describe('requestIdMiddleware', () => {
  it('adds X-Request-Id header to the response', async () => {
    const app = await makeApp();
    const res = await app.request('/test');
    expect(res.headers.get('X-Request-Id')).toMatch(UUID_RE);
  });

  it('generates a new UUID when no X-Request-Id header is sent', async () => {
    const app = await makeApp();
    const res = await app.request('/test');
    expect(res.headers.get('X-Request-Id')).toMatch(UUID_RE);
  });

  it('honors a valid UUID v4 inbound X-Request-Id', async () => {
    const app = await makeApp();
    const res = await app.request('/test', {
      headers: { 'X-Request-Id': VALID_V4 },
    });
    expect(res.headers.get('X-Request-Id')).toBe(VALID_V4);
  });

  // Negative: v1 UUID (version nibble = 1) must be rejected — proves the v4 check is real.
  it('rejects a UUID v1 inbound X-Request-Id and generates a new UUID', async () => {
    const app = await makeApp();
    const res = await app.request('/test', {
      headers: { 'X-Request-Id': UUID_V1 },
    });
    const returned = res.headers.get('X-Request-Id');
    // Must NOT echo back the v1 UUID.
    expect(returned).not.toBe(UUID_V1);
    // Must be a fresh v4.
    expect(returned).toMatch(UUID_RE);
  });

  it('replaces an invalid inbound X-Request-Id with a generated UUID', async () => {
    const app = await makeApp();
    const res = await app.request('/test', {
      headers: { 'X-Request-Id': 'not-a-uuid' },
    });
    const returned = res.headers.get('X-Request-Id');
    expect(returned).not.toBe('not-a-uuid');
    expect(returned).toMatch(UUID_RE);
  });

  it('sets c.get("requestId") to the echoed UUID', async () => {
    const app = await makeApp();
    const inbound = 'a1a2a3a4-b1b2-4c3c-8d4d-e5e6e7e8e9e0';
    const res = await app.request('/test', {
      headers: { 'X-Request-Id': inbound },
    });
    const body = await res.json() as { requestId: string };
    expect(body.requestId).toBe(inbound);
  });

  // No-inbound-header: generated id must be consistent between c.get('requestId') and the response header.
  it('generated id is consistent between context and X-Request-Id header when no inbound header is sent', async () => {
    const app = await makeApp();
    const res = await app.request('/test');
    const headerValue = res.headers.get('X-Request-Id');
    const body = await res.json() as { requestId: string };
    expect(body.requestId).toBe(headerValue);
  });
});
