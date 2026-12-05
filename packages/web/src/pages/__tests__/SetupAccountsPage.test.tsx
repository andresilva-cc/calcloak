// / disconnect dialog
// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const { mockApiGet, mockApiPost, mockApiDelete, mockToastSuccess, mockToastError, mockToastWarning } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockApiDelete: vi.fn(),
  mockToastSuccess: vi.fn(),
  mockToastError: vi.fn(),
  mockToastWarning: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('sonner', () => ({
  toast: {
    success: mockToastSuccess,
    error: mockToastError,
    warning: mockToastWarning,
  },
}));

vi.mock('../../api.js', () => ({
  api: { get: mockApiGet, post: mockApiPost, delete: mockApiDelete },
}));

vi.mock('../../components/AppHeader.js', () => ({
  AppHeader: () => <header />,
}));

// Import after mocks
import { SetupAccountsPage } from '../SetupAccountsPage.js';

// ---------------------------------------------------------------------------
// Render helpers
// ---------------------------------------------------------------------------

function renderPage(search = ''): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[`/setup/accounts${search}`]}>
      <Routes>
        <Route path="/setup/accounts" element={<SetupAccountsPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

function renderPageStrictMode(search = ''): ReturnType<typeof render> {
  return render(
    <React.StrictMode>
      <MemoryRouter initialEntries={[`/setup/accounts${search}`]}>
        <Routes>
          <Route path="/setup/accounts" element={<SetupAccountsPage />} />
        </Routes>
      </MemoryRouter>
    </React.StrictMode>,
  );
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

const accountA = {
  id: 'acc-a',
  provider: 'google',
  email: 'alice@example.com',
  status: 'active',
  createdAt: '2024-01-01',
  calendarCount: 2,
};

// ---------------------------------------------------------------------------
// Teardown
// ---------------------------------------------------------------------------

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

// ---------------------------------------------------------------------------
// setup intro card
// ---------------------------------------------------------------------------

describe('SetupAccountsPage intro card', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([]);
  });

  it('renders the intro key on the first step', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByText('setup.accounts.intro')).toBeInTheDocument());
  });
});

// ---------------------------------------------------------------------------
// WB7 — URL param stripping
// ---------------------------------------------------------------------------

describe('WB7 — SetupAccountsPage OAuth URL param stripping', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([]);
  });

  it('fires success toast when ?connected=google is present', async () => {
    renderPage('?connected=google');
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    });
  });

  it('calls window.history.replaceState to strip connected param', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    renderPage('?connected=google');
    await waitFor(() => {
      expect(replaceSpy).toHaveBeenCalledTimes(1);
    });
    const calls = replaceSpy.mock.calls as unknown as Array<[unknown, unknown, string]>;
    const calledUrl: string = calls[0]?.[2] ?? '';
    expect(calledUrl).not.toContain('connected');
    expect(calledUrl).not.toContain('error');
    replaceSpy.mockRestore();
  });

  it('fires toast exactly once (StrictMode double-invoke guard)', async () => {
    // StrictMode double-invokes effects in dev; oauthHandledRef must block the second run.
    // This test FAILS if the oauthHandledRef guard is removed from the effect.
    renderPageStrictMode('?connected=google');
    await waitFor(() => {
      expect(mockToastSuccess).toHaveBeenCalledTimes(1);
    });
    // Wait an extra tick to catch any late second invocation
    await new Promise<void>(r => setTimeout(r, 10));
    expect(mockToastSuccess).toHaveBeenCalledTimes(1);
  });

  it('fires warning toast when ?error=oauth_cancelled', async () => {
    renderPage('?error=oauth_cancelled');
    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledTimes(1);
    });
  });

  it('fires warning toast when ?error=identity_unavailable', async () => {
    renderPage('?error=identity_unavailable');
    await waitFor(() => {
      expect(mockToastWarning).toHaveBeenCalledTimes(1);
    });
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it('fires error toast when ?error=some_other_error', async () => {
    renderPage('?error=some_other_error');
    await waitFor(() => {
      expect(mockToastError).toHaveBeenCalledTimes(1);
    });
  });

  it('does not call replaceState when no oauth params present', async () => {
    const replaceSpy = vi.spyOn(window.history, 'replaceState');
    renderPage();
    await waitFor(() => expect(mockApiGet).toHaveBeenCalled());
    expect(replaceSpy).not.toHaveBeenCalled();
    replaceSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Q7 — SetupAccountsPage disconnect dialog
// ---------------------------------------------------------------------------

describe('Q7 — SetupAccountsPage disconnect dialog', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue([accountA]);
  });

  async function openDisconnectDialog(): Promise<void> {
    renderPage();
    await waitFor(() => expect(screen.getByText('alice@example.com')).toBeInTheDocument());
    fireEvent.click(
      screen.getByRole('button', { name: 'setup.accounts.disconnect_aria' }),
    );
    await waitFor(() =>
      expect(
        screen.getByText('setup.accounts.disconnect_title'),
      ).toBeInTheDocument(),
    );
  }

  it('shows the visibility-warning note in the disconnect dialog', async () => {
    await openDisconnectDialog();
    expect(document.querySelector('[role="note"]')).not.toBeNull();
    expect(
      screen.getByText('setup.accounts.disconnect_visibility_warning'),
    ).toBeInTheDocument();
  });

  it('confirming disconnect calls POST /accounts/:id/cleanup (never api.delete)', async () => {
    mockApiPost.mockResolvedValueOnce(undefined);

    await openDisconnectDialog();
    fireEvent.click(screen.getByText('common.disconnect'));

    await waitFor(() => {
      const calls = mockApiPost.mock.calls as unknown as Array<[string]>;
      expect(calls.some(c => c[0] === '/accounts/acc-a/cleanup')).toBe(true);
    });
    expect(mockApiDelete).not.toHaveBeenCalled();
  });

  it('does not render a checkbox in the disconnect dialog', async () => {
    await openDisconnectDialog();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});
