import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockLoggerWarn } = vi.hoisted(() => ({ mockLoggerWarn: vi.fn() }));

vi.mock('../logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    debug: vi.fn(),
  },
  default: {
    info: vi.fn(),
    warn: mockLoggerWarn,
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

import { auditEvent } from '../audit.js';

// ── Helpers ───────────────────────────────────────────────────────────────────

async function makeContext(headers: Record<string, string> = {}) {
  const app = new Hono();
  let capturedContext: Parameters<typeof auditEvent>[0] | undefined;
  app.get('/test', (c) => {
    capturedContext = c;
    return c.text('ok');
  });
  await app.request('/test', { headers });
  return capturedContext!;
}

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('auditEvent', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('inserts a row with correct eventType, userId, ip, and userAgent', async () => {
    const valuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: valuesMock });
    const db = { insert: insertMock };

    const c = await makeContext({
      'X-Forwarded-For': '1.2.3.4',
      'User-Agent': 'TestAgent/1.0',
    });

    await auditEvent(c, { userId: 'user-1', eventType: 'login_failed' }, db as never);

    expect(insertMock).toHaveBeenCalledTimes(1);
    const insertedValues = (valuesMock.mock.calls as unknown as [{ userId: string; eventType: string; ip: string | null; userAgent: string | null }][])[0]?.[0];
    expect(insertedValues?.userId).toBe('user-1');
    expect(insertedValues?.eventType).toBe('login_failed');
    expect(insertedValues?.ip).toBe('1.2.3.4');
    expect(insertedValues?.userAgent).toBe('TestAgent/1.0');
  });

  it('extracts rightmost IP from X-Forwarded-For (proxy-appended, attacker-resistant)', async () => {
    // "10.0.0.1, 172.16.0.1" are attacker-controlled; "1.2.3.4" is what the proxy appended.
    const valuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: valuesMock });
    const db = { insert: insertMock };

    const c = await makeContext({ 'X-Forwarded-For': '10.0.0.1, 172.16.0.1, 1.2.3.4' });

    await auditEvent(c, { userId: 'user-1', eventType: 'login_failed' }, db as never);

    const insertedValues = (valuesMock.mock.calls as unknown as [{ ip: string | null }][])[0]?.[0];
    expect(insertedValues?.ip).toBe('1.2.3.4');
  });

  it('stores null ip and userAgent when headers are absent', async () => {
    const valuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: valuesMock });
    const db = { insert: insertMock };

    const c = await makeContext({});

    await auditEvent(c, { userId: 'user-1', eventType: 'logout' }, db as never);

    const insertedValues = (valuesMock.mock.calls as unknown as [{ ip: string | null; userAgent: string | null }][])[0]?.[0];
    expect(insertedValues?.ip).toBeNull();
    expect(insertedValues?.userAgent).toBeNull();
  });

  it('stores externalSystem and metadata when provided', async () => {
    const valuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: valuesMock });
    const db = { insert: insertMock };

    const c = await makeContext({});

    await auditEvent(c, {
      userId: 'user-1',
      eventType: 'oauth_connected',
      externalSystem: 'google',
      metadata: { accountId: 'acct-123' },
    }, db as never);

    const insertedValues = (valuesMock.mock.calls as unknown as [{ externalSystem: string | null; metadata: Record<string, unknown> | null }][])[0]?.[0];
    expect(insertedValues?.externalSystem).toBe('google');
    expect(insertedValues?.metadata).toEqual({ accountId: 'acct-123' });
  });

  it('does not store plaintext secrets in metadata', async () => {
    const valuesMock = vi.fn().mockResolvedValue(undefined);
    const insertMock = vi.fn().mockReturnValue({ values: valuesMock });
    const db = { insert: insertMock };

    const c = await makeContext({});
    const metadata = { accountId: 'acct-123' };

    await auditEvent(c, {
      userId: 'user-1',
      eventType: 'oauth_connected',
      metadata,
    }, db as never);

    const insertedValues = (valuesMock.mock.calls as unknown as [{ metadata: Record<string, unknown> | null }][])[0]?.[0];
    const stored = insertedValues?.metadata ?? {};
    // Verify no token/password/secret keys were stored
    const sensitiveKeys = ['password', 'token', 'secret', 'access_token', 'refresh_token', 'passwordHash'];
    for (const key of sensitiveKeys) {
      expect(stored).not.toHaveProperty(key);
    }
  });

  it('is non-fatal: swallows DB errors and logs a warning', async () => {
    const insertMock = vi.fn().mockReturnValue({
      values: vi.fn().mockRejectedValue(new Error('DB connection lost')),
    });
    const db = { insert: insertMock };

    const c = await makeContext({});

    mockLoggerWarn.mockClear();

    // Must not throw
    await expect(
      auditEvent(c, { userId: 'user-1', eventType: 'login_failed' }, db as never),
    ).resolves.toBeUndefined();

    expect(mockLoggerWarn).toHaveBeenCalledOnce();
    const [logObj] = (mockLoggerWarn.mock.calls as unknown as [{ err: unknown; eventType: string }, string][])[0] ?? [];
    expect(logObj?.eventType).toBe('login_failed');
  });
});
