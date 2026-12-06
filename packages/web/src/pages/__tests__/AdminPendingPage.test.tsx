// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import type React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type * as ReactRouterDom from 'react-router-dom';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ── Hoisted mocks ─────────────────────────────────────────────────────────────

const { mockApiGet, mockApiPost, mockAuthState } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockAuthState: { isAdmin: true, isAuthenticated: true },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (opts !== undefined) return `${key}:${JSON.stringify(opts)}`;
      return key;
    },
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof ReactRouterDom>();
  return {
    ...actual,
    Navigate: ({ to }: { to: string }) => <div data-testid="navigate" data-to={to} />,
  };
});

vi.mock('sonner', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock('../../api.js', () => ({
  api: {
    get: mockApiGet,
    post: mockApiPost,
  },
}));

vi.mock('../../AuthContext.js', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('../../components/layouts/AuthenticatedLayout.js', () => ({
  AuthenticatedLayout: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="authenticated-layout">{children}</div>
  ),
}));

// Import after mocks
import { AdminPendingPage } from '../AdminPendingPage.js';
import { toast } from 'sonner';

// ── Helpers ───────────────────────────────────────────────────────────────────

interface PendingUser {
  id: string;
  email: string;
  displayName: string | null;
  createdAt: string;
}

function makePendingUser(id: string): PendingUser {
  return {
    id,
    email: `${id}@example.com`,
    displayName: null,
    createdAt: '2026-01-01T00:00:00Z',
  };
}

function makeListResponse(users: PendingUser[], hasMore = false) {
  return { users, hasMore, limit: 50, offset: 0 };
}

function renderPage(): ReturnType<typeof render> {
  return render(
    <MemoryRouter>
      <AdminPendingPage />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  mockAuthState.isAdmin = true;
  mockAuthState.isAuthenticated = true;
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('AdminPendingPage — non-admin redirect', () => {
  it('AdminRoute (not the page) handles non-admin redirect — page renders data when called directly', async () => {
    // The in-page redirect was removed; AdminRoute in App.tsx is the guard.
    // When AdminPendingPage is rendered directly in tests with isAdmin=true it loads normally.
    mockApiGet.mockResolvedValue(makeListResponse([]));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('admin.pending.empty_heading')).toBeInTheDocument();
    });
  });
});

describe('AdminPendingPage — empty queue', () => {
  beforeEach(() => {
    mockApiGet.mockResolvedValue(makeListResponse([]));
  });

  it('renders the empty state heading when queue is empty', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('admin.pending.empty_heading')).toBeInTheDocument();
    });
  });
});

describe('AdminPendingPage — populated queue', () => {
  const users = [makePendingUser('u1'), makePendingUser('u2')];

  beforeEach(() => {
    mockApiGet.mockResolvedValue(makeListResponse(users));
  });

  it('renders pending user emails', async () => {
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('u1@example.com')).toBeInTheDocument();
      expect(screen.getByText('u2@example.com')).toBeInTheDocument();
    });
  });

  it('approve button calls POST /admin/users/:id/approve', async () => {
    mockApiPost.mockResolvedValue({ user: { id: 'u1', email: 'u1@example.com', status: 'active' } });
    const user = userEvent.setup();
    renderPage();

    // Wait for list to appear
    const approveButtons = await screen.findAllByText('admin.pending.approve');
    await user.click((approveButtons)[0] as HTMLElement);

    await waitFor(() => {
      expect(mockApiPost).toHaveBeenCalledWith('/admin/users/u1/approve');
    });
  });

  it('removes the row on successful approve', async () => {
    mockApiPost.mockResolvedValue({ user: { id: 'u1', email: 'u1@example.com', status: 'active' } });
    const user = userEvent.setup();
    renderPage();

    const approveButtons = await screen.findAllByText('admin.pending.approve');
    await user.click((approveButtons)[0] as HTMLElement);

    await waitFor(() => {
      expect(screen.queryByText('u1@example.com')).not.toBeInTheDocument();
    });
    // u2 still present
    expect(screen.getByText('u2@example.com')).toBeInTheDocument();
  });

  it('shows success toast after approve', async () => {
    mockApiPost.mockResolvedValue({ user: { status: 'active' } });
    const user = userEvent.setup();
    renderPage();

    const approveButtons = await screen.findAllByText('admin.pending.approve');
    await user.click((approveButtons)[0] as HTMLElement);

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledTimes(1);
    });
  });

  it('shows error toast on failed approve (row stays)', async () => {
    mockApiPost.mockRejectedValue(new Error('network error'));
    const user = userEvent.setup();
    renderPage();

    const approveButtons = await screen.findAllByText('admin.pending.approve');
    await user.click((approveButtons)[0] as HTMLElement);

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledTimes(1);
    });
    // Row must stay
    expect(screen.getByText('u1@example.com')).toBeInTheDocument();
  });
});

describe('AdminPendingPage — load error', () => {
  it('shows load error when API fails', async () => {
    mockApiGet.mockRejectedValue(new Error('server error'));
    renderPage();
    await waitFor(() => {
      expect(screen.getByText('admin.pending.load_error')).toBeInTheDocument();
    });
  });
});
