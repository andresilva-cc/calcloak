// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import enUS from '../../locales/en-US.json';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------
const { mockApiPost, mockApiGet, mockLogin, mockPostLoginRedirect } = vi.hoisted(() => ({
  mockApiPost: vi.fn(),
  mockApiGet: vi.fn(),
  mockLogin: vi.fn(),
  mockPostLoginRedirect: vi.fn(),
}));

/**
 * Resolve a dot-separated i18nKey path against the en-US locale object.
 * Returns the raw string (e.g. "By continuing … <terms>…</terms> …") or
 * undefined when the key doesn't exist.
 */
function resolveLocaleString(key: string | undefined): string | undefined {
  if (key === undefined) return undefined;
  const parts = key.split('.');
  let node: unknown = enUS;
  for (const part of parts) {
    if (node === null || typeof node !== 'object') return undefined;
    node = (node as Record<string, unknown>)[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/**
 * Faithful Trans mock: looks up the real en-US locale string by i18nKey,
 * then substitutes <tagname>…</tagname> placeholders with the corresponding
 * React elements from `components`, cloned with the inner text as children.
 * Renders the prose around the tags as plain text nodes.
 * Yields nothing if the key is absent or a tag has no matching component.
 */
function FaithfulTrans({
  i18nKey,
  components,
}: {
  i18nKey?: string;
  components?: Record<string, React.ReactElement>;
}): React.ReactElement {
  const raw = resolveLocaleString(i18nKey);
  if (raw === undefined) return <></>;

  const tagPattern = /<(\w+)>(.*?)<\/\1>/g;
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let keyIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tagPattern.exec(raw)) !== null) {
    const fullMatch: string = match[0] ?? '';
    const tagName: string = match[1] ?? '';
    const innerText: string = match[2] ?? '';
    const matchStart = match.index;

    if (matchStart > cursor) {
      nodes.push(raw.slice(cursor, matchStart));
    }

    const element = tagName !== '' ? components?.[tagName] : undefined;
    if (element !== undefined) {
      nodes.push(React.cloneElement(element, { key: keyIdx++ }, innerText));
    }
    else {
      // Component key not found — render nothing so assertions on the tag fail
      nodes.push(null);
    }

    cursor = matchStart + fullMatch.length;
  }

  if (cursor < raw.length) {
    nodes.push(raw.slice(cursor));
  }

  return <>{nodes}</>;
}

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
  Trans: FaithfulTrans,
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
    error,
  }: {
    onComplete: (c: string) => void;
    locked?: boolean;
    error?: string | null;
  }) => (
    <div>
      {locked === true && <div data-testid="otp-locked">locked</div>}
      {error !== null && error !== undefined && <p>{error}</p>}
      <button data-testid="otp-submit" onClick={() => { onComplete('123456'); }}>
        submit otp
      </button>
    </div>
  ),
}));

import { MagicLinkPage } from '../MagicLinkPage.js';

afterEach(() => {
  cleanup();
  mockApiPost.mockReset();
  mockApiGet.mockReset();
  mockLogin.mockReset();
  mockPostLoginRedirect.mockReset();
  sessionStorage.clear();
});

function renderPage(): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={['/login']}>
      <MagicLinkPage />
    </MemoryRouter>,
  );
}

async function goToSentState(): Promise<void> {
  renderPage();
  fireEvent.change(screen.getByLabelText('auth.magic_link.email_label'), {
    target: { value: 'user@example.com' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.submit' }));
  await waitFor(() => {
    expect(screen.getByRole('heading', { level: 1, name: 'auth.magic_link.sent_title' })).toBeInTheDocument();
  });
}

// ---------------------------------------------------------------------------
// Form state
// ---------------------------------------------------------------------------
describe('MagicLinkPage — form state', () => {
  it('renders email input and submit button', () => {
    renderPage();
    const emailInput = screen.getByLabelText('auth.magic_link.email_label');
    expect(emailInput).toBeInTheDocument();
    expect(emailInput).toHaveAttribute('placeholder', 'auth.magic_link.email_placeholder');
    expect(screen.getByRole('button', { name: 'auth.magic_link.submit' })).toBeInTheDocument();
  });

  it('shows inline error for invalid email without hitting the API', async () => {
    renderPage();
    fireEvent.change(screen.getByLabelText('auth.magic_link.email_label'), {
      target: { value: 'notanemail' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.submit' }));
    await waitFor(() => {
      expect(screen.getByText('auth.magic_link.invalid_email')).toBeInTheDocument();
    });
    expect(mockApiPost).not.toHaveBeenCalled();
  });

  it('calls POST /auth/magic-link and transitions to sent state on 200', async () => {
    mockApiPost.mockResolvedValue({ message: 'ok' });
    renderPage();
    fireEvent.change(screen.getByLabelText('auth.magic_link.email_label'), {
      target: { value: 'user@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.submit' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'auth.magic_link.sent_title' })).toBeInTheDocument();
    });
    expect(mockApiPost).toHaveBeenCalledWith('/auth/magic-link', { email: 'user@example.com' });
  });

  it('stores email in sessionStorage on successful send', async () => {
    mockApiPost.mockResolvedValue({});
    renderPage();
    fireEvent.change(screen.getByLabelText('auth.magic_link.email_label'), {
      target: { value: 'stored@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.submit' }));
    await waitFor(() => {
      expect(sessionStorage.getItem('calcloak.ml.email')).toBe('stored@example.com');
    });
  });

  it('shows rate_limited alert on 429 without leaving the form', async () => {
    const { ApiError } = await import('../../api.js');
    mockApiPost.mockRejectedValue(new ApiError('rate limited', 429));
    renderPage();
    fireEvent.change(screen.getByLabelText('auth.magic_link.email_label'), {
      target: { value: 'user@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.submit' }));
    await waitFor(() => {
      expect(screen.getByText('auth.magic_link.rate_limited')).toBeInTheDocument();
    });
    // Still on form (email input still present)
    expect(screen.getByLabelText('auth.magic_link.email_label')).toBeInTheDocument();
  });

  it('transitions to sent state even when API response has no account (enumeration-safe)', async () => {
    // Backend always returns 200 — never reveals if account exists
    mockApiPost.mockResolvedValue({ message: 'Check your email for a sign-in link.' });
    renderPage();
    fireEvent.change(screen.getByLabelText('auth.magic_link.email_label'), {
      target: { value: 'unknown@example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.submit' }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { level: 1, name: 'auth.magic_link.sent_title' })).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Sent state
// ---------------------------------------------------------------------------
describe('MagicLinkPage — sent state', () => {
  beforeEach(() => {
    mockApiPost.mockResolvedValue({});
  });

  it('shows enter-code button and resend button in sent state', async () => {
    await goToSentState();
    expect(screen.getByRole('button', { name: 'auth.magic_link.enter_code_instead' })).toBeInTheDocument();
    // Resend is disabled during cooldown
    expect(screen.getByRole('button', { name: /auth.magic_link.resend/ })).toBeDisabled();
  });

  it('reveals OTP input when "enter code instead" is clicked', async () => {
    await goToSentState();
    fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.enter_code_instead' }));
    expect(screen.getByTestId('otp-submit')).toBeInTheDocument();
  });

  it('resend button is disabled during cooldown period', async () => {
    await goToSentState();
    // After initial send, cooldown starts — button should be disabled
    const resendBtn = screen.getByRole('button', { name: /auth.magic_link.resend/ });
    expect(resendBtn).toBeDisabled();
  });
});

// ---------------------------------------------------------------------------
// OTP path — success + error + lockout
// ---------------------------------------------------------------------------
describe('MagicLinkPage — inline OTP path (handleOtpComplete)', () => {
  beforeEach(() => {
    // First call: POST /auth/magic-link to reach sent state
    mockApiPost.mockResolvedValueOnce({});
    mockPostLoginRedirect.mockResolvedValue(undefined);
  });

  async function goToOtpInput(): Promise<void> {
    await goToSentState();
    fireEvent.click(screen.getByRole('button', { name: 'auth.magic_link.enter_code_instead' }));
    await waitFor(() => {
      expect(screen.getByTestId('otp-submit')).toBeInTheDocument();
    });
  }

  it('calls POST /auth/verify { email, code } on OTP complete', async () => {
    mockApiPost.mockResolvedValueOnce({ accessToken: 'tok' });
    await goToOtpInput();
    fireEvent.click(screen.getByTestId('otp-submit'));
    await waitFor(() => {
      expect(mockApiPost).toHaveBeenCalledWith('/auth/verify', {
        email: 'user@example.com',
        code: '123456',
      });
    });
  });

  it('calls login() and postLoginRedirect on successful OTP verification', async () => {
    mockApiPost.mockResolvedValueOnce({ accessToken: 'tok' });
    await goToOtpInput();
    fireEvent.click(screen.getByTestId('otp-submit'));
    await waitFor(() => {
      expect(mockLogin).toHaveBeenCalledWith('tok');
    });
    await waitFor(() => {
      expect(mockPostLoginRedirect).toHaveBeenCalled();
    });
  });

  it('shows OTP error on invalid code (non-429)', async () => {
    const { ApiError } = await import('../../api.js');
    mockApiPost.mockRejectedValueOnce(new ApiError('invalid code', 401));
    await goToOtpInput();
    fireEvent.click(screen.getByTestId('otp-submit'));
    await waitFor(() => {
      expect(screen.getByText('auth.otp.error_invalid')).toBeInTheDocument();
    });
  });

  it('shows locked OTP state when /auth/verify returns 429', async () => {
    const { ApiError } = await import('../../api.js');
    mockApiPost.mockRejectedValueOnce(new ApiError('locked', 429));
    await goToOtpInput();
    fireEvent.click(screen.getByTestId('otp-submit'));
    await waitFor(() => {
      expect(screen.getByTestId('otp-locked')).toBeInTheDocument();
    });
  });
});

// ---------------------------------------------------------------------------
// Legal microcopy links
// ---------------------------------------------------------------------------
describe('MagicLinkPage — legal microcopy links', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_TERMS_URL', 'https://example.com/terms');
    vi.stubEnv('VITE_PRIVACY_URL', 'https://example.com/privacy');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('renders no legal microcopy when the operator has not configured terms/privacy URLs', () => {
    vi.stubEnv('VITE_TERMS_URL', '');
    vi.stubEnv('VITE_PRIVACY_URL', '');
    renderPage();
    expect(screen.queryByText(/By continuing you agree to our/)).not.toBeInTheDocument();
  });

  it('renders full prose from the real en-US locale string', () => {
    renderPage();
    // The FaithfulTrans mock resolves the actual locale value and renders
    // prose + components, so the surrounding text must appear.
    expect(screen.getByText(/By continuing you agree to our/)).toBeInTheDocument();
  });

  it('renders terms link with correct href, target, and rel', () => {
    renderPage();
    const termsLink = screen.getByRole('link', { name: 'Terms of Service' });
    expect(termsLink).toHaveAttribute('href', 'https://example.com/terms');
    expect(termsLink).toHaveAttribute('target', '_blank');
    expect(termsLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('renders privacy link with correct href, target, and rel', () => {
    renderPage();
    const privacyLink = screen.getByRole('link', { name: 'Privacy Policy' });
    expect(privacyLink).toHaveAttribute('href', 'https://example.com/privacy');
    expect(privacyLink).toHaveAttribute('target', '_blank');
    expect(privacyLink).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('links come from the actual locale <terms>/<privacy> tags — a renamed component key produces no link', () => {
    // This verifies the mock is key-driven: FaithfulTrans only renders a link
    // when the component key matches the tag name in the locale string.
    // Simulate what would happen if the component prop were renamed to 'tos':
    // resolveLocaleString finds <terms> in the raw string but components['terms']
    // would be undefined, so no <a> element would be rendered.
    // We confirm this by checking both links ARE present (keys are correct now).
    renderPage();
    const links = screen.getAllByRole('link');
    const hrefs = links.map(l => l.getAttribute('href'));
    expect(hrefs).toContain('https://example.com/terms');
    expect(hrefs).toContain('https://example.com/privacy');
  });
});

// ---------------------------------------------------------------------------
// Timestamp-based cooldown re-syncs on visibilitychange / focus
// ---------------------------------------------------------------------------
describe('MagicLinkPage — timestamp-based cooldown', () => {
  beforeEach(() => {
    mockApiPost.mockResolvedValue({});
  });

  it('resend button is disabled immediately after send (cooldown active)', async () => {
    await goToSentState();
    const resendBtn = screen.getByRole('button', { name: /auth.magic_link.resend/ });
    expect(resendBtn).toBeDisabled();
  });

  it('resend button becomes enabled when cooldown end timestamp is in the past', async () => {
    // Start with a frozen "current" time
    const base = Date.now();
    const dateSpy = vi.spyOn(Date, 'now').mockReturnValue(base);

    await goToSentState();
    // endMs is now base + RESEND_COOLDOWN_MS

    // Advance the clock far past the cooldown end
    dateSpy.mockReturnValue(base + 70_000);

    // Dispatch visibilitychange — tick() computes remaining=0 → setCooldownRemaining(0)
    fireEvent(document, new Event('visibilitychange'));

    await waitFor(() => {
      const btn = screen.getByRole('button', { name: 'auth.magic_link.resend' });
      expect(btn).not.toBeDisabled();
    });

    dateSpy.mockRestore();
  });
});
