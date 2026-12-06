// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthProvider, SESSION_FLAG_KEY, useAuth } from '../../AuthContext.js';

// Minimal consumer component to observe auth state.
function AuthStatus(): React.ReactElement {
  const { isAuthenticated } = useAuth();
  return <div data-testid="status">{isAuthenticated ? 'authenticated' : 'unauthenticated'}</div>;
}

// Consumer that exposes role and isAdmin from the context.
function AdminStatus(): React.ReactElement {
  const { role, isAdmin } = useAuth();
  return (
    <div>
      <span data-testid="role">{role ?? 'null'}</span>
      <span data-testid="is-admin">{isAdmin ? 'yes' : 'no'}</span>
    </div>
  );
}

// api.ts validates VITE_API_BASE_URL at load time — mock it to avoid the throw.
vi.mock('../../api.js', () => ({
  setAuthRef: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(message: string, public readonly status: number) {
      super(message);
    }
  },
}));

vi.mock('i18next', () => ({
  default: {
    changeLanguage: vi.fn().mockResolvedValue(undefined),
    language: 'en-US',
  },
}));

describe('AuthProvider — session flag and refresh behaviour', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.test');
    vi.stubGlobal('fetch', mockFetch);
    localStorage.clear();
    document.documentElement.lang = '';
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('does NOT call /v1/auth/refresh when SESSION_FLAG_KEY is absent (first-time visitor)', async () => {
    // No session flag set
    render(
      <AuthProvider>
        <AuthStatus />
      </AuthProvider>,
    );

    // Wait for loading to finish
    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('unauthenticated');
    });

    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('calls /v1/auth/refresh when SESSION_FLAG_KEY is present (returning user)', async () => {
    localStorage.setItem(SESSION_FLAG_KEY, '1');

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: () => Promise.resolve(null),
    });

    render(
      <AuthProvider>
        <AuthStatus />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('unauthenticated');
    });

    expect(mockFetch).toHaveBeenCalledWith(
      'https://api.test/v1/auth/refresh',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    );
  });

  it('sets SESSION_FLAG_KEY in localStorage when login() is called via successful refresh', async () => {
    localStorage.setItem(SESSION_FLAG_KEY, '1');

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ accessToken: 'tok123' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ locale: 'en-US', email: 'user@test.com' }),
      });

    render(
      <AuthProvider>
        <AuthStatus />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('authenticated');
    });

    expect(localStorage.getItem(SESSION_FLAG_KEY)).toBe('1');
  });

  it('removes SESSION_FLAG_KEY when refresh returns 401 (expired session)', async () => {
    localStorage.setItem(SESSION_FLAG_KEY, '1');

    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: () => Promise.resolve(null),
    });

    render(
      <AuthProvider>
        <AuthStatus />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('unauthenticated');
    });

    expect(localStorage.getItem(SESSION_FLAG_KEY)).toBeNull();
  });
});

describe('AuthProvider — transient refresh failures keep the session', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.test');
    vi.stubGlobal('fetch', mockFetch);
    localStorage.clear();
    localStorage.setItem(SESSION_FLAG_KEY, '1');
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it.each([
    ['429 rate limited', { ok: false, status: 429, json: () => Promise.resolve({}) }],
    ['503 server error', { ok: false, status: 503, json: () => Promise.resolve({}) }],
  ])('keeps SESSION_FLAG_KEY and shows a retry screen on %s', async (_label, response) => {
    mockFetch.mockResolvedValueOnce(response);

    render(
      <AuthProvider>
        <AuthStatus />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    expect(screen.queryByTestId('status')).not.toBeInTheDocument();
    expect(localStorage.getItem(SESSION_FLAG_KEY)).toBe('1');
  });

  it('keeps SESSION_FLAG_KEY and shows a retry screen on a network error', async () => {
    mockFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    render(
      <AuthProvider>
        <AuthStatus />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeInTheDocument();
    });
    expect(localStorage.getItem(SESSION_FLAG_KEY)).toBe('1');
  });

  it('retry re-runs the refresh and signs the user in when it succeeds', async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 429, json: () => Promise.resolve({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: () => Promise.resolve({ accessToken: 'tok' }) })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'u1', locale: 'en-US', email: 'user@test.com', status: 'active', role: 'user' }),
      });

    render(
      <AuthProvider>
        <AuthStatus />
      </AuthProvider>,
    );

    const retry = await screen.findByRole('button');
    fireEvent.click(retry);

    await waitFor(() => {
      expect(screen.getByTestId('status')).toHaveTextContent('authenticated');
    });
    const refreshCalls = mockFetch.mock.calls.filter(([url]) => String(url).endsWith('/v1/auth/refresh'));
    expect(refreshCalls).toHaveLength(2);
  });
});

describe('AuthContext — role and isAdmin', () => {
  const mockFetch = vi.fn();

  beforeEach(() => {
    vi.stubEnv('VITE_API_BASE_URL', 'https://api.test');
    vi.stubGlobal('fetch', mockFetch);
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it('isAdmin is false when role is "user"', async () => {
    localStorage.setItem(SESSION_FLAG_KEY, '1');

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ accessToken: 'tok' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'u1', locale: 'en-US', email: 'user@test.com', status: 'active', role: 'user' }),
      });

    render(
      <AuthProvider>
        <AdminStatus />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('role')).toHaveTextContent('user');
      expect(screen.getByTestId('is-admin')).toHaveTextContent('no');
    });
  });

  it('isAdmin is true when role is "admin"', async () => {
    localStorage.setItem(SESSION_FLAG_KEY, '1');

    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ accessToken: 'tok' }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ id: 'u1', locale: 'en-US', email: 'admin@test.com', status: 'active', role: 'admin' }),
      });

    render(
      <AuthProvider>
        <AdminStatus />
      </AuthProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('role')).toHaveTextContent('admin');
      expect(screen.getByTestId('is-admin')).toHaveTextContent('yes');
    });
  });
});
