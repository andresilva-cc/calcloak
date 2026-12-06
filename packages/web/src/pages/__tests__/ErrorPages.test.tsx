// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as ReactRouterDom from 'react-router-dom';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockNavigate = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouterDom>();
  return {
    ...actual,
    useNavigate: () => mockNavigate,
  };
});

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: {
      changeLanguage: vi.fn().mockResolvedValue(undefined),
      language: 'en-US',
    },
  }),
}));

// Import after mocks
import { GenericErrorPage } from '../GenericErrorPage.js';
import { NotFoundPage } from '../NotFoundPage.js';

afterEach(() => {
  cleanup();
  mockNavigate.mockReset();
});

function renderWithRouter(ui: React.ReactElement): ReturnType<typeof render> {
  return render(<MemoryRouter>{ui}</MemoryRouter>);
}

// -------------------------------------------------------------------
// GenericErrorPage
// -------------------------------------------------------------------
describe('GenericErrorPage', () => {
  it('renders Retry button when onRetry is provided', () => {
    const onRetry = vi.fn();
    renderWithRouter(<GenericErrorPage onRetry={onRetry} />);
    expect(screen.getByRole('button', { name: 'errors.retry' })).toBeInTheDocument();
  });

  it('does not render Retry button when onRetry is not provided', () => {
    renderWithRouter(<GenericErrorPage />);
    expect(screen.queryByRole('button', { name: 'errors.retry' })).not.toBeInTheDocument();
  });

  it('renders a Go-home button that navigates to /', async () => {
    const user = userEvent.setup();
    renderWithRouter(<GenericErrorPage />);
    const goHome = screen.getByRole('button', { name: 'errors.go_home' });
    expect(goHome).toBeInTheDocument();
    await user.click(goHome);
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('renders a Contact-support mailto link when VITE_SUPPORT_EMAIL is set', () => {
    vi.stubEnv('VITE_SUPPORT_EMAIL', 'support@example.com');
    renderWithRouter(<GenericErrorPage />);
    const link = screen.getByRole('link', { name: 'errors.contact_support' });
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute('href', 'mailto:support@example.com');
    expect(screen.getByText('errors.contact_support_hint')).toBeInTheDocument();
    vi.unstubAllEnvs();
  });

  it('hides the Contact-support link and hint when VITE_SUPPORT_EMAIL is unset', () => {
    vi.stubEnv('VITE_SUPPORT_EMAIL', '');
    renderWithRouter(<GenericErrorPage />);
    expect(screen.queryByRole('link', { name: 'errors.contact_support' })).not.toBeInTheDocument();
    expect(screen.queryByText('errors.contact_support_hint')).not.toBeInTheDocument();
    vi.unstubAllEnvs();
  });
});

// -------------------------------------------------------------------
// NotFoundPage
// -------------------------------------------------------------------
describe('NotFoundPage', () => {
  it('renders Go-home button that navigates to /', async () => {
    const user = userEvent.setup();
    renderWithRouter(<NotFoundPage />);
    const goHome = screen.getByRole('button', { name: 'errors.go_home' });
    expect(goHome).toBeInTheDocument();
    await user.click(goHome);
    expect(mockNavigate).toHaveBeenCalledWith('/');
  });

  it('renders a Contact-support mailto link when VITE_SUPPORT_EMAIL is set', () => {
    vi.stubEnv('VITE_SUPPORT_EMAIL', 'support@example.com');
    renderWithRouter(<NotFoundPage />);
    const link = screen.getByRole('link', { name: 'errors.contact_support' });
    expect(link).toBeInTheDocument();
    expect(link).toHaveAttribute('href', 'mailto:support@example.com');
    vi.unstubAllEnvs();
  });
});
