// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import type * as ReactRouterDom from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { mockApiGet, mockToastError, mockNavigate } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockToastError: vi.fn(),
  mockNavigate: vi.fn(),
}));

vi.mock('../../api.js', () => ({
  api: { get: mockApiGet },
  setAuthRef: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(message: string, public readonly status: number) {
      super(message);
    }
  },
}));

vi.mock('sonner', () => ({
  toast: { error: mockToastError },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (key === 'accounts.reauth_banner_one') return '1 account needs reconnecting';
      if (key === 'accounts.reauth_banner_other') {
        const count = params !== undefined ? (params['count'] as number | undefined) ?? '' : '';
        return `${count} accounts need reconnecting`;
      }
      if (key === 'accounts.reauth_banner_cta') return 'Reconnect';
      if (key === 'accounts.reauth_banner_dismiss') return 'Dismiss';
      return key;
    },
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouterDom>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

// Import after mocks
import { ReauthBanner } from '../ReauthBanner.js';

const SESSION_KEY = 'calcloak_reauth_banner_dismissed';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  sessionStorage.removeItem(SESSION_KEY);
});

function renderBanner(path = '/dashboard'): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ReauthBanner />
    </MemoryRouter>,
  );
}

// ---------------------------------------------------------------------------
// Account fixtures
// ---------------------------------------------------------------------------

function makeAccount(overrides: Partial<{ id: string; email: string; status: string; provider: string }> = {}) {
  return {
    id: overrides.id ?? 'acc-1',
    provider: overrides.provider ?? 'google',
    email: overrides.email ?? 'user@example.com',
    status: overrides.status ?? 'active',
    createdAt: '2024-01-01',
    calendarCount: 2,
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('ReauthBanner — no broken accounts', () => {
  it('renders nothing when all accounts are active', async () => {
    mockApiGet.mockResolvedValue([
      makeAccount({ status: 'active' }),
      makeAccount({ id: 'acc-2', status: 'connected' }),
    ]);
    const { container } = renderBanner();
    await waitFor(() => expect(mockApiGet).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });

  it('renders nothing when there are no accounts', async () => {
    mockApiGet.mockResolvedValue([]);
    const { container } = renderBanner();
    await waitFor(() => expect(mockApiGet).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});

describe('ReauthBanner — singular banner (1 broken account)', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([
      makeAccount({ status: 'needs_reauth' }),
    ]);
  });

  it('renders the singular message when 1 account needs reauth', async () => {
    renderBanner();
    await screen.findByText('1 account needs reconnecting');
    expect(screen.getByText('1 account needs reconnecting')).toBeInTheDocument();
  });

  it('renders the Reconnect CTA button', async () => {
    renderBanner();
    await screen.findByText('Reconnect');
    expect(screen.getByRole('button', { name: 'Reconnect' })).toBeInTheDocument();
  });

  it('renders the dismiss button with correct aria-label', async () => {
    renderBanner();
    await screen.findByText('1 account needs reconnecting');
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });

  it('also shows banner for accounts with status=error', async () => {
    mockApiGet.mockResolvedValue([makeAccount({ status: 'error' })]);
    renderBanner();
    await screen.findByText('1 account needs reconnecting');
    expect(screen.getByText('1 account needs reconnecting')).toBeInTheDocument();
  });
});

describe('ReauthBanner — plural banner (2+ broken accounts)', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([
      makeAccount({ id: 'acc-1', email: 'a@example.com', status: 'needs_reauth' }),
      makeAccount({ id: 'acc-2', email: 'b@example.com', status: 'error' }),
    ]);
  });

  it('renders plural message when 2 accounts need reauth', async () => {
    renderBanner();
    await screen.findByText('2 accounts need reconnecting');
    expect(screen.getByText('2 accounts need reconnecting')).toBeInTheDocument();
  });

  it('CTA with >1 broken accounts navigates to /accounts (no API call)', async () => {
    const user = userEvent.setup();
    renderBanner('/dashboard');
    await screen.findByText('Reconnect');
    const cta = screen.getByRole('button', { name: 'Reconnect' });
    await user.click(cta);
    // Navigates to /accounts
    expect(mockNavigate).toHaveBeenCalledWith('/accounts');
    // Does NOT call accounts/connect
    const connectCalls = (mockApiGet.mock.calls as unknown as Array<[string]>).filter(
      c => c[0].includes('/accounts/connect'),
    );
    expect(connectCalls).toHaveLength(0);
  });
});

describe('ReauthBanner — dismiss behaviour', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([makeAccount({ status: 'needs_reauth' })]);
  });

  it('dismiss hides the banner', async () => {
    const user = userEvent.setup();
    const { container } = renderBanner();
    await screen.findByRole('button', { name: 'Dismiss' });
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(container.firstChild).toBeNull();
  });

  it('dismiss sets the sessionStorage flag', async () => {
    const user = userEvent.setup();
    renderBanner();
    await screen.findByRole('button', { name: 'Dismiss' });
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(sessionStorage.getItem(SESSION_KEY)).toBe('1');
  });

  it('does not render when sessionStorage flag is already set', async () => {
    sessionStorage.setItem(SESSION_KEY, '1');
    const { container } = renderBanner();
    // Even after accounts load, banner stays hidden
    await waitFor(() => expect(mockApiGet).toHaveBeenCalled());
    expect(container.firstChild).toBeNull();
  });
});

describe('ReauthBanner — CTA with 1 broken account calls connect endpoint', () => {
  let originalLocationDescriptor: PropertyDescriptor | undefined;

  beforeEach(() => {
    originalLocationDescriptor = Object.getOwnPropertyDescriptor(window, 'location');
    Object.defineProperty(window, 'location', { value: { href: '' }, writable: true });
  });

  afterEach(() => {
    if (originalLocationDescriptor !== undefined) {
      Object.defineProperty(window, 'location', originalLocationDescriptor);
    }
  });

  it('calls /accounts/connect/<provider>?from=/accounts when CTA clicked, regardless of current page', async () => {
    const user = userEvent.setup();
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') {
        return Promise.resolve([makeAccount({ status: 'needs_reauth', provider: 'google' })]);
      }
      if (path.includes('/accounts/connect/')) {
        return Promise.resolve({ url: 'https://oauth.example.com/auth' });
      }
      return Promise.reject(new Error(`Unexpected: ${path}`));
    });

    renderBanner('/dashboard');
    await screen.findByText('Reconnect');
    await user.click(screen.getByRole('button', { name: 'Reconnect' }));

    await waitFor(() => {
      const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
      const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
      expect(connectCall).toBeDefined();
      const [path, query] = (connectCall?.[0] ?? '').split('?');
      expect(path).toBe('/accounts/connect/google');
      const params = new URLSearchParams(query);
      expect(params.get('from')).toBe('/accounts');
    });
  });

  // reconnect identity guard: the broken account's id must be forwarded
  // so the server can embed it in the OAuth state.
  it('includes the broken account id as accountId', async () => {
    const user = userEvent.setup();
    mockApiGet.mockImplementation((path: string) => {
      if (path === '/accounts') {
        return Promise.resolve([makeAccount({ id: 'acc-broken-1', status: 'needs_reauth', provider: 'google' })]);
      }
      if (path.includes('/accounts/connect/')) {
        return Promise.resolve({ url: 'https://oauth.example.com/auth' });
      }
      return Promise.reject(new Error(`Unexpected: ${path}`));
    });

    renderBanner('/dashboard');
    await screen.findByText('Reconnect');
    await user.click(screen.getByRole('button', { name: 'Reconnect' }));

    await waitFor(() => {
      const calls = mockApiGet.mock.calls as unknown as Array<[string]>;
      const connectCall = calls.find(c => c[0].includes('/accounts/connect/'));
      expect(connectCall).toBeDefined();
      const [, query] = (connectCall?.[0] ?? '').split('?');
      const params = new URLSearchParams(query);
      expect(params.get('accountId')).toBe('acc-broken-1');
    });
  });
});
