// @vitest-environment jsdom
import { render } from '@testing-library/react';
import { MemoryRouter, useNavigate } from 'react-router';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { App } from '../../App.js';

// Minimal mock for useAuth — App.tsx renders authenticated content conditionally.
vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({ isAuthenticated: false }),
}));

// Mock all page components to avoid deep dependency chains in unit tests.
vi.mock('../../pages/MagicLinkPage.js', () => ({
  MagicLinkPage: () => <div>MagicLink</div>,
  SESSION_EMAIL_KEY: 'calcloak.ml.email',
}));
vi.mock('../../pages/AuthCallbackPage.js', () => ({
  AuthCallbackPage: () => <div>AuthCallback</div>,
}));
vi.mock('../../pages/DashboardPage.js', () => ({
  DashboardPage: () => <div>Dashboard</div>,
}));
vi.mock('../../pages/AccountsPage.js', () => ({
  AccountsPage: () => <div>Accounts</div>,
}));
vi.mock('../../pages/MappingsPage.js', () => ({
  MappingsPage: () => <div>Mappings</div>,
}));
vi.mock('../../pages/SettingsPage.js', () => ({
  SettingsPage: () => <div>Settings</div>,
}));
vi.mock('../../pages/SetupRedirectPage.js', () => ({
  SetupRedirectPage: () => <div>SetupRedirect</div>,
}));
vi.mock('../../pages/SetupAccountsPage.js', () => ({
  SetupAccountsPage: () => <div>SetupAccounts</div>,
}));
vi.mock('../../pages/SetupCalendarsPage.js', () => ({
  SetupCalendarsPage: () => <div>SetupCalendars</div>,
}));
vi.mock('../../pages/SetupWizardMappingsPage.js', () => ({
  SetupWizardMappingsPage: () => <div>SetupMappings</div>,
}));
vi.mock('../../pages/SetupConfirmPage.js', () => ({
  SetupConfirmPage: () => <div>SetupConfirm</div>,
}));
vi.mock('../../pages/NotFoundPage.js', () => ({
  NotFoundPage: () => <div>NotFound</div>,
}));

describe('ScrollToTop', () => {
  let scrollToSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    scrollToSpy = vi.fn();
    vi.stubGlobal('scrollTo', scrollToSpy);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('does NOT call window.scrollTo when navigating to a hashed URL', async () => {
    let navigate!: ReturnType<typeof useNavigate>;

    function NavigateCapture(): null {
      navigate = useNavigate();
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/login']}>
        <NavigateCapture />
        <App />
      </MemoryRouter>,
    );

    const callsBefore = scrollToSpy.mock.calls.length;

    // Navigate to the same path with a hash — scrollTo must NOT fire
    void navigate('/login#section');

    // Wait briefly for any effects to flush, then assert no new calls
    await vi.waitFor(() => {
      expect(scrollToSpy.mock.calls.length).toBe(callsBefore);
    });
  });

  it('calls window.scrollTo(0, 0) when the route changes', async () => {
    // Render App on /login first, then navigate to /auth/callback
    let navigate!: ReturnType<typeof useNavigate>;

    function NavigateCapture(): null {
      navigate = useNavigate();
      return null;
    }

    render(
      <MemoryRouter initialEntries={['/login']}>
        <NavigateCapture />
        <App />
      </MemoryRouter>,
    );

    // scrollTo should have been called on mount (initial route render)
    expect(scrollToSpy).toHaveBeenCalledWith(0, 0);

    const callsBefore = scrollToSpy.mock.calls.length;

    // Navigate to a different route — use an unknown path (404, no auth guard)
    void navigate('/does-not-exist');

    // scrollTo should be called again after navigation
    await vi.waitFor(() => {
      expect(scrollToSpy.mock.calls.length).toBeGreaterThan(callsBefore);
    });
    const lastCall = (scrollToSpy.mock.calls as unknown as number[][])[scrollToSpy.mock.calls.length - 1];
    expect(lastCall?.[0]).toBe(0);
    expect(lastCall?.[1]).toBe(0);
  });
});
