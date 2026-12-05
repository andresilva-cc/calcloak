// @vitest-environment jsdom
import { cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockApiGet, mockNavigate } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockNavigate: vi.fn(),
}));

vi.mock('../../api.js', () => ({
  api: { get: mockApiGet },
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    constructor(message: string, status: number, code?: string) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => mockNavigate,
}));

vi.mock('../../auth-constants.js', () => ({
  SESSION_EMAIL_KEY: 'calcloak.ml.email',
}));

import { usePostLoginRedirect } from '../usePostLoginRedirect.js';

afterEach(() => {
  cleanup();
  mockApiGet.mockReset();
  mockNavigate.mockReset();
  sessionStorage.clear();
});

function setup(): () => Promise<void> {
  const { result } = renderHook(() => usePostLoginRedirect());
  return result.current;
}

describe('usePostLoginRedirect — routing', () => {
  it('navigates to /dashboard when active user has ≥1 mapping', async () => {
    // 1st call: /users/me → active; 2nd call: /sync-mappings → [mapping]
    mockApiGet.mockResolvedValueOnce({ status: 'active' }).mockResolvedValueOnce([{ id: '1' }]);
    const redirect = setup();
    await redirect();
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard');
  });

  it('navigates to /setup/accounts when active user has no mappings', async () => {
    mockApiGet.mockResolvedValueOnce({ status: 'active' }).mockResolvedValueOnce([]);
    const redirect = setup();
    await redirect();
    expect(mockNavigate).toHaveBeenCalledWith('/setup/accounts');
  });

  it('navigates to /setup/accounts when API throws', async () => {
    mockApiGet.mockRejectedValue(new Error('network error'));
    const redirect = setup();
    await redirect();
    expect(mockNavigate).toHaveBeenCalledWith('/setup/accounts');
  });

  it('navigates to /dashboard for pending_invite user (skips mappings probe)', async () => {
    mockApiGet.mockResolvedValueOnce({ status: 'pending_invite' });
    const redirect = setup();
    await redirect();
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard');
    // Should NOT call /sync-mappings (gated endpoint would 403)
    expect(mockApiGet).toHaveBeenCalledTimes(1);
  });

  it('removes SESSION_EMAIL_KEY from sessionStorage on redirect', async () => {
    mockApiGet.mockResolvedValueOnce({ status: 'active' }).mockResolvedValueOnce([{ id: '1' }]);
    sessionStorage.setItem('calcloak.ml.email', 'test@example.com');
    const redirect = setup();
    await redirect();
    expect(sessionStorage.getItem('calcloak.ml.email')).toBeNull();
  });

  it('navigates to /dashboard when API throws ApiError(403, INVITE_REQUIRED)', async () => {
    // Simulates: somehow the /users/me call itself fails with INVITE_REQUIRED
    // (or a downstream gated endpoint). The catch branch must route to /dashboard.
    const { ApiError } = await import('../../api.js');
    mockApiGet.mockRejectedValueOnce(new ApiError('Invite required', 403, 'INVITE_REQUIRED'));
    const redirect = setup();
    await redirect();
    expect(mockNavigate).toHaveBeenCalledWith('/dashboard');
  });
});
