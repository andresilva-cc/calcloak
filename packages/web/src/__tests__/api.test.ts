// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@sentry/react', () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

describe('api — VITE_API_BASE_URL must be set at load time', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('throws when VITE_API_BASE_URL is not set', async () => {
    vi.stubEnv('VITE_API_BASE_URL', undefined as unknown as string);
    await expect(import('../api.js')).rejects.toThrow('VITE_API_BASE_URL is not set');
  });

  it('does not throw when VITE_API_BASE_URL is set', async () => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.test');
    await expect(import('../api.js')).resolves.toBeDefined();
  });
});

// Regression: concurrent 401s must share a single refresh call.
// Three simultaneous requests with an expired token should trigger exactly one
// POST /v1/auth/refresh and all three should succeed on retry.

describe('api — concurrent 401 refresh deduplication', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.test');
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('three concurrent 401s trigger exactly one refresh call and all requests retry successfully', async () => {
    const { api, setAuthRef, _resetRefreshPromise } = await import('../api.js');

    _resetRefreshPromise();

    let currentToken = 'expired-token';
    const loginMock = vi.fn((token: string) => {
      currentToken = token;
    });
    const logoutMock = vi.fn();
    setAuthRef({
      getToken: () => currentToken,
      login: loginMock,
      logout: logoutMock,
      refetchMe: vi.fn().mockResolvedValue(undefined),
    });

    let refreshCallCount = 0;

    mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
      const urlStr = String(url);

      if (urlStr.includes('/v1/auth/refresh')) {
        refreshCallCount++;
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: (_: string) => 'application/json' },
          json: () => Promise.resolve({ accessToken: 'new-token' }),
        });
      }

      const authHeader = (opts?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
      if (authHeader === 'Bearer expired-token') {
        return Promise.resolve({
          ok: false,
          status: 401,
          statusText: 'Unauthorized',
          headers: { get: (_: string) => null },
          json: () => Promise.resolve({ error: { message: 'Unauthorized' } }),
        });
      }

      // Retry with new token — return success
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: (_: string) => 'application/json' },
        json: () => Promise.resolve({ data: 'ok' }),
      });
    });

    // Fire three concurrent requests simultaneously
    const [r1, r2, r3] = await Promise.all([
      api.get('/things/1'),
      api.get('/things/2'),
      api.get('/things/3'),
    ]);

    expect(refreshCallCount).toBe(1);
    expect(r1).toBeDefined();
    expect(r2).toBeDefined();
    expect(r3).toBeDefined();
    expect(logoutMock).not.toHaveBeenCalled();
  });

  it('logs out when refresh fails for all concurrent 401 requests', async () => {
    const { api, setAuthRef, _resetRefreshPromise } = await import('../api.js');

    _resetRefreshPromise();

    const loginMock = vi.fn();
    const logoutMock = vi.fn();
    const windowStub = { location: { href: '' } };
    vi.stubGlobal('window', windowStub);

    setAuthRef({
      getToken: () => 'expired-token',
      login: loginMock,
      logout: logoutMock,
      refetchMe: vi.fn().mockResolvedValue(undefined),
    });

    mockFetch.mockImplementation((url: string) => {
      const urlStr = String(url);
      if (urlStr.includes('/v1/auth/refresh')) {
        return Promise.resolve({
          ok: false,
          status: 401,
          headers: { get: () => null },
          json: () => Promise.resolve({}),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: { get: () => null },
        json: () => Promise.resolve({ error: { message: 'Unauthorized' } }),
      });
    });

    await expect(Promise.all([
      api.get('/things/1'),
      api.get('/things/2'),
    ])).rejects.toThrow('Session expired');

    expect(logoutMock).toHaveBeenCalled();
    expect(windowStub.location.href).toBe('/login');
  });
});

describe('api — refresh token malformed-success handling', () => {
  const mockFetch = vi.fn();

  beforeEach(async () => {
    vi.resetModules();
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.test');
    vi.stubGlobal('fetch', mockFetch);
    const Sentry = await import('@sentry/react');
    vi.mocked(Sentry.captureMessage).mockClear();
    vi.mocked(Sentry.captureException).mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it('malformed-success (200 but no accessToken) triggers logout AND emits Sentry warning', async () => {
    const { api, setAuthRef, _resetRefreshPromise } = await import('../api.js');
    const Sentry = await import('@sentry/react');

    _resetRefreshPromise();

    const loginMock = vi.fn();
    const logoutMock = vi.fn();
    const windowStub = { location: { href: '' } };
    vi.stubGlobal('window', windowStub);

    setAuthRef({
      getToken: () => 'expired-token',
      login: loginMock,
      logout: logoutMock,
      refetchMe: vi.fn().mockResolvedValue(undefined),
    });

    mockFetch.mockImplementation((url: string) => {
      const urlStr = String(url);
      if (urlStr.includes('/v1/auth/refresh')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: () => Promise.resolve({}),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: { get: () => null },
        json: () => Promise.resolve({ error: { message: 'Unauthorized' } }),
      });
    });

    await expect(api.get('/things/1')).rejects.toThrow('Session expired');

    expect(logoutMock).toHaveBeenCalled();
    expect(windowStub.location.href).toBe('/login');
    expect(vi.mocked(Sentry.captureMessage)).toHaveBeenCalledWith(
      'auth refresh returned 2xx without accessToken',
      'warning',
    );
  });

  it('JSON-parse-error on 2xx resolves to logout and captures Sentry exception', async () => {
    const { api, setAuthRef, _resetRefreshPromise } = await import('../api.js');
    const Sentry = await import('@sentry/react');

    _resetRefreshPromise();

    const loginMock = vi.fn();
    const logoutMock = vi.fn();
    const windowStub = { location: { href: '' } };
    vi.stubGlobal('window', windowStub);

    setAuthRef({
      getToken: () => 'expired-token',
      login: loginMock,
      logout: logoutMock,
      refetchMe: vi.fn().mockResolvedValue(undefined),
    });

    mockFetch.mockImplementation((url: string) => {
      const urlStr = String(url);
      if (urlStr.includes('/v1/auth/refresh')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'text/html' },
          json: () => Promise.reject(new SyntaxError('bad json')),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: { get: () => null },
        json: () => Promise.resolve({ error: { message: 'Unauthorized' } }),
      });
    });

    await expect(api.get('/things/1')).rejects.toThrow('Session expired');

    expect(logoutMock).toHaveBeenCalled();
    expect(windowStub.location.href).toBe('/login');
    expect(vi.mocked(Sentry.captureException)).toHaveBeenCalled();
    const capturedError = (
      vi.mocked(Sentry.captureException).mock.calls as unknown as [Error][]
    )[0]?.[0];
    expect(capturedError).toBeInstanceOf(Error);
    expect(capturedError!.message).toContain('200');
  });

  it('valid 200 with accessToken retries successfully and does NOT emit Sentry warning', async () => {
    const { api, setAuthRef, _resetRefreshPromise } = await import('../api.js');
    const Sentry = await import('@sentry/react');

    _resetRefreshPromise();

    let currentToken = 'expired-token';
    const loginMock = vi.fn((token: string) => {
      currentToken = token;
    });
    const logoutMock = vi.fn();

    setAuthRef({
      getToken: () => currentToken,
      login: loginMock,
      logout: logoutMock,
      refetchMe: vi.fn().mockResolvedValue(undefined),
    });

    mockFetch.mockImplementation((url: string, opts?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes('/v1/auth/refresh')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          headers: { get: () => 'application/json' },
          json: () => Promise.resolve({ accessToken: 'new-token' }),
        });
      }
      const authHeader
        = (opts?.headers as Record<string, string> | undefined)?.['Authorization'] ?? '';
      if (authHeader === 'Bearer expired-token') {
        return Promise.resolve({
          ok: false,
          status: 401,
          statusText: 'Unauthorized',
          headers: { get: () => null },
          json: () => Promise.resolve({ error: { message: 'Unauthorized' } }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        headers: { get: () => 'application/json' },
        json: () => Promise.resolve({ data: 'ok' }),
      });
    });

    const result = await api.get('/things/1');

    expect(result).toBeDefined();
    expect(loginMock).toHaveBeenCalledWith('new-token');
    expect(logoutMock).not.toHaveBeenCalled();
    expect(vi.mocked(Sentry.captureMessage)).not.toHaveBeenCalled();
    expect(vi.mocked(Sentry.captureException)).not.toHaveBeenCalled();
  });
});

describe('api — transient refresh failures keep the session', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.test');
    vi.stubGlobal('fetch', mockFetch);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    mockFetch.mockReset();
  });

  async function setup(refreshResponse: () => Promise<unknown>) {
    const { api, setAuthRef, _resetRefreshPromise, ApiError } = await import('../api.js');
    _resetRefreshPromise();
    const logoutMock = vi.fn();
    const windowStub = { location: { href: '' } };
    vi.stubGlobal('window', windowStub);
    setAuthRef({
      getToken: () => 'expired-token',
      login: vi.fn(),
      logout: logoutMock,
      refetchMe: vi.fn().mockResolvedValue(undefined),
    });
    mockFetch.mockImplementation((url: string) => {
      if (String(url).includes('/v1/auth/refresh')) {
        return refreshResponse();
      }
      return Promise.resolve({
        ok: false,
        status: 401,
        statusText: 'Unauthorized',
        headers: { get: () => null },
        json: () => Promise.resolve({ error: { message: 'Unauthorized' } }),
      });
    });
    return { api, ApiError, logoutMock, windowStub };
  }

  it.each([
    [429, 'RATE_LIMITED'],
    [503, 'SERVICE_UNAVAILABLE'],
  ])('refresh %i surfaces an ApiError and does not log out', async (status, code) => {
    const { api, ApiError, logoutMock, windowStub } = await setup(() => Promise.resolve({
      ok: false,
      status,
      statusText: 'Error',
      headers: { get: () => 'application/json' },
      json: () => Promise.resolve({ error: { code, message: 'Too many requests', status } }),
    }));

    const err = await api.get('/things/1').catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ApiError);
    expect((err as InstanceType<typeof ApiError>).status).toBe(status);
    expect((err as InstanceType<typeof ApiError>).code).toBe(code);
    expect(logoutMock).not.toHaveBeenCalled();
    expect(windowStub.location.href).toBe('');
  });

  it('refresh network error does not log out', async () => {
    const { api, logoutMock, windowStub } = await setup(() => Promise.reject(new TypeError('Failed to fetch')));

    await expect(api.get('/things/1')).rejects.toThrow('Failed to fetch');

    expect(logoutMock).not.toHaveBeenCalled();
    expect(windowStub.location.href).toBe('');
  });
});
