// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

// Provide minimal Auth context. Unauthenticated so auth routes are reachable.
vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({ isAuthenticated: false }),
}));

// Mock page components — vi.mock intercepts dynamic imports too.
vi.mock('../../pages/MagicLinkPage.js', () => ({
  MagicLinkPage: () => <div data-testid="page-magic-link">MagicLink</div>,
  SESSION_EMAIL_KEY: 'calcloak.ml.email',
}));
vi.mock('../../pages/AuthCallbackPage.js', () => ({
  AuthCallbackPage: () => <div data-testid="page-callback">Callback</div>,
}));
vi.mock('../../pages/DashboardPage.js', () => ({
  DashboardPage: () => <div data-testid="page-dashboard">Dashboard</div>,
}));
vi.mock('../../pages/AccountsPage.js', () => ({
  AccountsPage: () => <div data-testid="page-accounts">Accounts</div>,
}));
vi.mock('../../pages/MappingsPage.js', () => ({
  MappingsPage: () => <div data-testid="page-mappings">Mappings</div>,
}));
vi.mock('../../pages/SettingsPage.js', () => ({
  SettingsPage: () => <div data-testid="page-settings">Settings</div>,
}));
vi.mock('../../pages/NotFoundPage.js', () => ({
  NotFoundPage: () => <div data-testid="page-404">NotFound</div>,
}));
vi.mock('../../pages/SetupRedirectPage.js', () => ({
  SetupRedirectPage: () => <div data-testid="page-setup-redirect">SetupRedirect</div>,
}));
vi.mock('../../pages/SetupAccountsPage.js', () => ({
  SetupAccountsPage: () => <div data-testid="page-setup-accounts">SetupAccounts</div>,
}));
vi.mock('../../pages/SetupCalendarsPage.js', () => ({
  SetupCalendarsPage: () => <div data-testid="page-setup-calendars">SetupCalendars</div>,
}));
vi.mock('../../pages/SetupWizardMappingsPage.js', () => ({
  SetupWizardMappingsPage: () => <div data-testid="page-setup-mappings">SetupMappings</div>,
}));
vi.mock('../../pages/SetupConfirmPage.js', () => ({
  SetupConfirmPage: () => <div data-testid="page-setup-confirm">SetupConfirm</div>,
}));

// Import App after mocks so vi.mock interceptors are in place before lazy() runs.
import { App } from '../../App.js';

afterEach(() => {
  cleanup();
});

describe('lazy routes', () => {
  it('redirects / to the sign-in page when signed out', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('page-magic-link')).toBeInTheDocument();
    });
  });

  it('renders the magic-link page at /login after Suspense resolves', async () => {
    render(
      <MemoryRouter initialEntries={['/login']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('page-magic-link')).toBeInTheDocument();
    });
  });

  it('renders the callback page at /auth/callback after Suspense resolves', async () => {
    render(
      <MemoryRouter initialEntries={['/auth/callback?token=abc']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('page-callback')).toBeInTheDocument();
    });
  });

  it('renders 404 page after Suspense resolves', async () => {
    render(
      <MemoryRouter initialEntries={['/this-route-does-not-exist']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('page-404')).toBeInTheDocument();
    });
  });

  it('redirects unauthenticated user from /dashboard to /login', async () => {
    render(
      <MemoryRouter initialEntries={['/dashboard']}>
        <App />
      </MemoryRouter>,
    );
    // Unauthenticated → ProtectedRoute redirects to /login → MagicLinkPage renders
    await waitFor(() => {
      expect(screen.getByTestId('page-magic-link')).toBeInTheDocument();
    });
  });

  it('/register renders 404 (route removed)', async () => {
    render(
      <MemoryRouter initialEntries={['/register']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('page-404')).toBeInTheDocument();
    });
  });

  it('/forgot-password renders 404 (route removed)', async () => {
    render(
      <MemoryRouter initialEntries={['/forgot-password']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('page-404')).toBeInTheDocument();
    });
  });

  it('/reset-password renders 404 (route removed)', async () => {
    render(
      <MemoryRouter initialEntries={['/reset-password']}>
        <App />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('page-404')).toBeInTheDocument();
    });
  });
});
