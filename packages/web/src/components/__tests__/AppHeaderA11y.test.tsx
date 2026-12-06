// @vitest-environment jsdom
// Tests focused on the a11y contract of the Radix Dialog mobile menu:
// focus management, aria-hidden background, inert overlay.
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../api.js', () => ({
  api: {
    get: vi.fn().mockResolvedValue({ unreadCount: 0, notifications: [] }),
    post: vi.fn().mockResolvedValue({}),
    patch: vi.fn().mockResolvedValue({}),
    delete: vi.fn().mockResolvedValue({}),
  },
  setAuthRef: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(message: string, public readonly status: number) {
      super(message);
    }
  },
}));

vi.mock('../../AuthContext.js', () => ({
  useAuth: () => ({
    logout: vi.fn(),
    userEmail: 'test@example.com',
    isAuthenticated: true,
  }),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const map: Record<string, string> = {
        'nav.main_nav_aria': 'Main navigation',
        'nav.dashboard': 'Dashboard',
        'nav.accounts': 'Accounts',
        'nav.mappings': 'Mappings',
        'nav.settings': 'Settings',
        'nav.logout': 'Sign out',
        'nav.user_menu_aria': 'User menu',
        'nav.mobile_open_aria': 'Open menu',
        'nav.mobile_close_aria': 'Close menu',
        'nav.mobile_nav_aria': 'Mobile navigation',
        'notifications.bell_aria': 'Notifications',
        'logo.home_aria': 'Go to home',
      };
      return map[key] ?? key;
    },
    i18n: {
      changeLanguage: vi.fn().mockResolvedValue(undefined),
      language: 'en-US',
    },
  }),
  Trans: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('../../hooks/useBrowserLocale.js', () => ({
  useBrowserLocale: vi.fn(),
}));

// Must import after mocks
import { AppHeader } from '../AppHeader.js';

function renderHeader(path = '/dashboard'): ReturnType<typeof render> {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AppHeader />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = () => undefined;
  window.HTMLElement.prototype.releasePointerCapture = () => undefined;
  window.HTMLElement.prototype.scrollIntoView = () => undefined;
});

describe('AppHeader mobile menu — focus management', () => {
  it('moves focus into the dialog content when the menu opens', async () => {
    const user = userEvent.setup();
    renderHeader();
    const trigger = screen.getByRole('button', { name: 'Open menu' });
    await user.click(trigger);
    // Radix Dialog traps focus inside Content; active element must be inside the panel
    const panel = document.querySelector('[role="dialog"]');
    expect(panel).toBeInTheDocument();
    await waitFor(() => {
      expect(panel).toContainElement(document.activeElement as HTMLElement);
    });
  });

  it('returns focus to the trigger after closing via the close button', async () => {
    const user = userEvent.setup();
    renderHeader();
    const trigger = screen.getByRole('button', { name: 'Open menu' });
    await user.click(trigger);
    // Close via the internal Close button
    const closeBtn = screen.getByRole('button', { name: 'Close menu' });
    await user.click(closeBtn);
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });

  it('returns focus to the trigger after closing via Escape', async () => {
    const user = userEvent.setup();
    renderHeader();
    const trigger = screen.getByRole('button', { name: 'Open menu' });
    await user.click(trigger);
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(document.activeElement).toBe(trigger);
    });
  });
});

describe('AppHeader mobile menu — background inert/aria-hidden', () => {
  it('Radix marks background content outside the dialog as aria-hidden when open, and removes it on close', async () => {
    const user = userEvent.setup();
    renderHeader();

    const trigger = screen.getByRole('button', { name: 'Open menu' });

    // The main nav link (Desktop nav) is outside the dialog — it must be hidden when the dialog opens.
    // Radix uses the aria-hidden library which marks siblings of the portal within the header scope.
    const dashboardLink = screen.getByRole('link', { name: 'Dashboard', hidden: true });

    // Before open: nav link must NOT be aria-hidden
    expect(dashboardLink).not.toHaveAttribute('aria-hidden', 'true');
    expect(dashboardLink.closest('[aria-hidden="true"]')).toBeNull();

    await user.click(trigger);

    // After open: the nav area containing the dashboard link is aria-hidden by Radix
    await waitFor(() => {
      // Either the link itself or one of its ancestors is aria-hidden
      const hiddenAncestor = dashboardLink.closest('[aria-hidden="true"]');
      expect(hiddenAncestor).not.toBeNull();
    });

    // Close via Escape and confirm aria-hidden is removed
    await user.keyboard('{Escape}');
    await waitFor(() => {
      expect(dashboardLink.closest('[aria-hidden="true"]')).toBeNull();
    });
  });

  it('dialog has role="dialog" with accessible label', async () => {
    const user = userEvent.setup();
    renderHeader();
    await user.click(screen.getByRole('button', { name: 'Open menu' }));
    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();
    // aria-label is set on DialogPrimitive.Content
    expect(dialog).toHaveAttribute('aria-label', 'Mobile navigation');
  });
});
