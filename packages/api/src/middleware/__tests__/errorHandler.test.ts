// errorHandler uses request-scoped child logger
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/node', () => ({
  captureException: vi.fn(),
}));

const mockChildLogger = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
const mockModuleLogger = {
  child: vi.fn().mockReturnValue(mockChildLogger),
  info: vi.fn(),
  error: vi.fn(),
  warn: vi.fn(),
};

vi.mock('../../lib/logger.js', () => ({
  logger: mockModuleLogger,
  default: mockModuleLogger,
}));

describe('errorHandler', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockModuleLogger.child.mockReturnValue(mockChildLogger);
  });

  it('uses c.get("logger") for 500 errors — requestId propagates via child logger', async () => {
    const { errorHandler } = await import('../errorHandler.js');
    const { requestIdMiddleware } = await import('../requestId.js');

    const app = new Hono<{
      Variables: {
        requestId: string;
        logger: typeof mockChildLogger;
      };
    }>();
    app.use('*', requestIdMiddleware);
    app.get('/boom', () => {
      throw new Error('unexpected failure');
    });
    app.onError(errorHandler);

    const res = await app.request('/boom');

    expect(res.status).toBe(500);
    // The child logger (set by requestIdMiddleware) must be used, not the module logger.
    expect(mockChildLogger.error).toHaveBeenCalledOnce();
    const [bindings, msg] = (mockChildLogger.error.mock.calls as unknown as [Record<string, unknown>, string][])[0] ?? [];
    expect(msg).toBe('request error');
    expect(bindings).toHaveProperty('err');
  });

  it('falls back to module logger when no child logger is set on context', async () => {
    // Build an app WITHOUT requestIdMiddleware so c.get('logger') returns undefined.
    const { errorHandler } = await import('../errorHandler.js');
    const app = new Hono();
    app.get('/boom', () => {
      throw new Error('fallback test');
    });
    app.onError(errorHandler);

    const res = await app.request('/boom');
    expect(res.status).toBe(500);
    expect(mockModuleLogger.error).toHaveBeenCalledOnce();
  });
});
