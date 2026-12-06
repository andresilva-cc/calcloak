// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const { mockApiPost, mockApiGet, mockLogin, mockPostLoginRedirect } = vi.hoisted(() => ({
  mockApiPost: vi.fn(),
  mockApiGet: vi.fn(),
  mockLogin: vi.fn(),
  mockPostLoginRedirect: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (params !== undefined) {
        return Object.entries(params).reduce<string>(
          (s, [k, v]) => s.replace(`{{${k}}}`, String(v)),
          key,
        );
      }
      return key;
    },
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../api.js', () => ({
  api: { post: mockApiPost, get: mockApiGet },
  ApiError: class ApiError extends Error {
    status: number;
    code?: string;
    constructor(message: string, status: number, code?: string) {
      super(message);
      this.name = 'ApiError';
      this.status = status;
      this.code = code;
    }
  },
}));

vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({
    login: mockLogin,
    isAuthenticated: false,
  }),
}));

vi.mock('../../hooks/usePostLoginRedirect.js', () => ({
  usePostLoginRedirect: () => mockPostLoginRedirect,
}));

vi.mock('../../components/layouts/PublicLayout.js', () => ({
  PublicLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="public-layout">{children}</div>
  ),
}));

vi.mock('../../components/OtpInput.js', () => ({
  OtpInput: ({
    onComplete,
    locked,
  }: {
    onComplete: (c: string) => void;
    locked?: boolean;
  }) => (
    <div>
      {locked === true && <div data-testid="otp-locked">locked</div>}
      <button data-testid="otp-submit" onClick={() => { onComplete('123456'); }}>
        submit otp
      </button>
    </div>
  ),
}));

import { AuthCallbackPage } from '../AuthCallbackPage.js';

afterEach(() => {
  cleanup();
  mockApiPost.mockReset();
  mockApiGet.mockReset();
  mockLogin.mockReset();
  mockPostLoginRedirect.mockReset();
  sessionStorage.clear();
});

function renderCallback(search = '?token=abc'): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[`/auth/callback${search}`]}>
      <AuthCallbackPage />
    </MemoryRouter>,
  );
}

// ---------------------------------------------------------------------------
// CRITICAL: No API call on mount
// ---------------------------------------------------------------------------
describe('AuthCallbackPage — prefetch safety (no on-mount API call)', () => {
  it('does NOT call any API endpoint on mount/render — token consumed only on button click', () => {
    // This is the single most important test: scanners GET the link before the user;
    // we must not consume the token until a human gestures (clicks the button).
    renderCallback('?token=abc123');
    expect(mockApiPost).not.toHaveBeenCalled();
    expect(mockApiGet).not.toHaveBeenCalled();
  });

  it('renders the confirm button in ready state without making any API calls', () => {
    renderCallback('?token=test-token');
    expect(screen.getByRole('button', { name: 'auth.callback.confirm_button' })).toBeInTheDocument();
    // No API calls should have been made
    expect(mockApiPost).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Missing token
// ---------------------------------------------------------------------------
describe('AuthCallbackPage — missing token', () => {
  it('shows error state when no token is in the URL', () => {
    renderCallback('');
    expect(screen.getByText('auth.callback.missing_token_body')).toBeInTheDocument();
    expect(mockApiPost).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Token scrubbed from URL/history on mount
// ---------------------------------------------------------------------------
describe('AuthCallbackPage — token scrubbing', () => {
  it('calls replaceState to remove token from URL when token is present', () => {
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
    renderCallback('?token=secret-token');
    expect(replaceStateSpy).toHaveBeenCalledWith(null, '', '/auth/callback');
    replaceStateSpy.mockRestore();
  });

  it('does NOT call replaceState when token is absent', () => {
    const replaceStateSpy = vi.spyOn(window.history, 'replaceState');
    renderCallback('');
    expect(replaceStateSpy).not.toHaveBeenCalled();
    replaceStateSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Confirm button triggers POST
// ---------------------------------------------------------------------------
describe('AuthCallbackPage — confirm button fires verify POST', () => {
  beforeEach(() => {
    mockPostLoginRedirect.mockResolvedValue(undefined);
  });

  it('calls POST /auth/verify { token } only after the button is clicked', async () => {
    mockApiPost.mockResolvedValue({ accessToken: 'tok123' });
    renderCallback('?token=mytoken');

    // Verify no call yet
    expect(mockApiPost).not.toHaveBeenCalled();

    // Now click
    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.confirm_button' }));

    await waitFor(() => {
      expect(mockApiPost).toHaveBeenCalledWith('/auth/verify', { token: 'mytoken' });
    });
  });

  it('calls login() and redirects on successful verify', async () => {
    mockApiPost.mockResolvedValue({ accessToken: 'tok123' });
    renderCallback('?token=mytoken');

    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.confirm_button' }));

    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith('tok123');
    });
    await waitFor(() => {
      expect(mockPostLoginRedirect).toHaveBeenCalled();
    });
  });

  it('shows error state on 400 from verify (invalid/expired/wrong-browser)', async () => {
    const { ApiError } = await import('../../api.js');
    mockApiPost.mockRejectedValue(new ApiError('invalid', 400));
    renderCallback('?token=badtoken');

    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.confirm_button' }));

    await waitFor(() => {
      expect(screen.getByText('auth.callback.error_body')).toBeInTheDocument();
    });
  });

  it('shows OTP fallback in the error state after a 400', async () => {
    const { ApiError } = await import('../../api.js');
    mockApiPost.mockRejectedValue(new ApiError('invalid', 400));
    renderCallback('?token=badtoken');

    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.confirm_button' }));

    await waitFor(() => {
      expect(screen.getByText('auth.callback.error_otp_prompt')).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// OTP fallback in ready state
// ---------------------------------------------------------------------------
describe('AuthCallbackPage — OTP fallback path', () => {
  beforeEach(() => {
    mockPostLoginRedirect.mockResolvedValue(undefined);
    sessionStorage.setItem('calcloak.ml.email', 'user@example.com');
  });

  it('reveals OTP input when "use code instead" is clicked', () => {
    renderCallback('?token=abc');
    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.use_code_instead' }));
    expect(screen.getByTestId('otp-submit')).toBeInTheDocument();
  });

  it('calls POST /auth/verify { email, code } on OTP submit (no token)', async () => {
    mockApiPost.mockResolvedValue({ accessToken: 'tok' });
    renderCallback('?token=abc');

    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.use_code_instead' }));
    fireEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => {
      expect(mockApiPost).toHaveBeenCalledWith('/auth/verify', {
        email: 'user@example.com',
        code: '123456',
      });
    });
  });

  it('calls postLoginRedirect after successful OTP verification', async () => {
    mockApiPost.mockResolvedValue({ accessToken: 'tok' });
    renderCallback('?token=abc');

    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.use_code_instead' }));
    fireEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => {
      expect(mockPostLoginRedirect).toHaveBeenCalled();
    });
  });
});

// ---------------------------------------------------------------------------
// OTP lockout — 429 shows locked UI
// ---------------------------------------------------------------------------
describe('AuthCallbackPage — OTP lockout (429)', () => {
  it('shows locked OTP state when /auth/verify returns 429 in error-state OTP fallback', async () => {
    const { ApiError } = await import('../../api.js');
    // First: trigger error state via bad token
    mockApiPost
      .mockRejectedValueOnce(new ApiError('invalid', 400))
      .mockRejectedValueOnce(new ApiError('locked', 429));

    renderCallback('?token=badtoken');
    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.confirm_button' }));

    await waitFor(() => {
      expect(screen.getByText('auth.callback.error_otp_prompt')).toBeInTheDocument();
    });

    // Now submit OTP — should get 429
    fireEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('otp-locked')).toBeInTheDocument();
    });
  });

  it('shows locked OTP state when /auth/verify returns 429 in ready-state OTP fallback', async () => {
    const { ApiError } = await import('../../api.js');
    mockApiPost.mockRejectedValue(new ApiError('locked', 429));
    sessionStorage.setItem('calcloak.ml.email', 'user@example.com');

    renderCallback('?token=abc');
    fireEvent.click(screen.getByRole('button', { name: 'auth.callback.use_code_instead' }));
    fireEvent.click(screen.getByTestId('otp-submit'));

    await waitFor(() => {
      expect(screen.getByTestId('otp-locked')).toBeInTheDocument();
    });
  });
});
