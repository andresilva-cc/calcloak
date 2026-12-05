// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

const { mockApiGet, mockApiPost, mockApiPatch, mockApiDelete } = vi.hoisted(() => ({
  mockApiGet: vi.fn(),
  mockApiPost: vi.fn(),
  mockApiPatch: vi.fn(),
  mockApiDelete: vi.fn(),
}));

vi.mock('../../api.js', () => ({
  api: {
    get: mockApiGet,
    post: mockApiPost,
    patch: mockApiPatch,
    delete: mockApiDelete,
  },
  setAuthRef: vi.fn(),
  ApiError: class ApiError extends Error {
    constructor(message: string, public readonly status: number) {
      super(message);
    }
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const count = params != null && 'count' in params ? Number(params['count']) : undefined;
      // Mirror i18next plural dispatch for live_count
      if (key === 'notifications.live_count') {
        return count === 1
          ? `${count} unread notification`
          : `${count ?? ''} unread notifications`;
      }
      const map: Record<string, string> = {
        'notifications.bell_aria': 'Notifications',
        'notifications.bell_aria_unread': `${count ?? ''} unread notifications`,
        'notifications.title': 'Notifications',
        'notifications.mark_all_read': 'Mark all read',
        'notifications.clear_all': 'Clear all',
        'notifications.empty': 'You\'re all caught up',
        'notifications.panel_aria': 'Notifications panel',
        'notifications.list_aria': 'Notification list',
        'notifications.live_count_one': '1 unread notification',
        'notifications.live_count_other': `${count ?? ''} unread notifications`,
        'notifications.clear_all_error': 'Failed to clear notifications',
        'notifications.mark_all_error': 'Failed to mark all as read',
        'notifications.loading': 'Loading notifications…',
        'notifications.dismiss_aria': 'Dismiss',
        'notifications.timestamp_aria': `${params != null && 'time' in params ? String(params['time']) : ''}`,
      };
      return map[key] ?? key;
    },
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('sonner', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('../../lib/reconnect.js', () => ({
  reconnectAccount: vi.fn().mockResolvedValue(null),
}));

// Radix UI Popover uses pointer capture APIs not in JSDOM — polyfill them
function polyfillPointerCapture(): void {
  window.HTMLElement.prototype.hasPointerCapture = () => false;
  window.HTMLElement.prototype.setPointerCapture = () => undefined;
  window.HTMLElement.prototype.releasePointerCapture = () => undefined;
  window.HTMLElement.prototype.scrollIntoView = () => undefined;
}

// Must import after mocks
import { NotificationBell } from '../NotificationBell.js';
import { reconnectAccount } from '../../lib/reconnect.js';
import type { Notification } from '../NotificationItem.js';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

beforeEach(() => {
  polyfillPointerCapture();
  // Default: no unread notifications
  mockApiGet.mockResolvedValue({ unreadCount: 0, notifications: [] });
  mockApiPost.mockResolvedValue({});
  mockApiPatch.mockResolvedValue({});
  mockApiDelete.mockResolvedValue({});
});

describe('NotificationBell — basic render', () => {
  it('renders a bell icon button', async () => {
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Notifications' })).toBeInTheDocument();
    });
  });

  it('bell button has correct icon button dimensions', async () => {
    render(<NotificationBell onNavigate={vi.fn()} />);
    const bell = await screen.findByRole('button', { name: 'Notifications' });
    expect(bell.className).toContain('h-10');
    expect(bell.className).toContain('w-10');
  });
});

describe('NotificationBell — unread badge', () => {
  it('does not show a badge when there are no unread notifications', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 0, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    // Wait for fetch to complete
    await waitFor(() => {
      expect(mockApiGet).toHaveBeenCalled();
    });
    // Badge (span with rounded-full) should not be in the DOM
    const bell = screen.getByRole('button', { name: 'Notifications' });
    const badge = bell.querySelector('span[aria-hidden="true"]');
    expect(badge).toBeNull();
  });

  it('shows an unread badge when unreadCount > 0', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 3, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '3 unread notifications' })).toBeInTheDocument();
    });
    const bell = screen.getByRole('button', { name: '3 unread notifications' });
    const badge = bell.querySelector('span[aria-hidden="true"]');
    expect(badge).toBeInTheDocument();
    expect(badge?.textContent).toBe('3');
  });

  it('shows "9+" in badge when unreadCount > 9', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 15, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '15 unread notifications' })).toBeInTheDocument();
    });
    const bell = screen.getByRole('button', { name: '15 unread notifications' });
    const badge = bell.querySelector('span[aria-hidden="true"]');
    expect(badge?.textContent).toBe('9+');
  });

  it('uses error background for the badge', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 2, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '2 unread notifications' })).toBeInTheDocument();
    });
    const bell = screen.getByRole('button', { name: '2 unread notifications' });
    const badge = bell.querySelector('span[aria-hidden="true"]');
    expect(badge?.className).toContain('bg-error');
  });
});

describe('NotificationBell — API call', () => {
  it('calls api.get with /notifications?unread=true on mount', async () => {
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      expect(mockApiGet).toHaveBeenCalledWith('/notifications?unread=true');
    });
  });
});

describe('NotificationBell — one-shot aria-live region (WCAG 4.1.3)', () => {
  it('announces when unreadCount increases from 0 to a positive value', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 3, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      const liveRegion = document.querySelector('[aria-live="polite"]');
      expect(liveRegion?.textContent).toBe('3 unread notifications');
    });
  });

  it('announces singular form when unreadCount increases to 1', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 1, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      const liveRegion = document.querySelector('[aria-live="polite"]');
      expect(liveRegion?.textContent).toBe('1 unread notification');
    });
  });

  it('does NOT announce on initial mount when unreadCount is 0', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 0, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => expect(mockApiGet).toHaveBeenCalled());
    const liveRegion = document.querySelector('[aria-live="polite"]');
    expect(liveRegion?.textContent).toBe('');
  });

  it('clears announcement when unreadCount decreases (no duplicate announce on decrement)', async () => {
    // Start with 3 unread
    mockApiGet.mockResolvedValueOnce({ unreadCount: 3, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => {
      const liveRegion = document.querySelector('[aria-live="polite"]');
      expect(liveRegion?.textContent).toBe('3 unread notifications');
    });

    // Second fetch returns 1 (decrement — no new announcement)
    mockApiGet.mockResolvedValueOnce({ unreadCount: 1, notifications: [] });
    // Simulate visibility event to trigger another fetch
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => {
      const liveRegion = document.querySelector('[aria-live="polite"]');
      expect(liveRegion?.textContent).toBe('');
    });
  });

  it('only one polite live region is rendered (no duplicate always-on region)', async () => {
    mockApiGet.mockResolvedValue({ unreadCount: 2, notifications: [] });
    render(<NotificationBell onNavigate={vi.fn()} />);
    await waitFor(() => expect(mockApiGet).toHaveBeenCalled());
    const liveRegions = document.querySelectorAll('[aria-live="polite"]');
    expect(liveRegions).toHaveLength(1);
  });
});

describe('NotificationBell — visibility gate', () => {
  let visibilitySpy: MockInstance;

  beforeEach(() => {
    visibilitySpy = vi.spyOn(document, 'visibilityState', 'get');
  });

  afterEach(() => {
    visibilitySpy.mockRestore();
  });

  it('does NOT call fetch when tab is hidden and 30s interval fires', () => {
    vi.useFakeTimers();
    visibilitySpy.mockReturnValue('hidden');

    render(<NotificationBell onNavigate={vi.fn()} />);

    // Clear the mount-time call (happens before 30s)
    mockApiGet.mockClear();

    vi.advanceTimersByTime(30_000);

    // Should not have called fetch since tab is hidden
    expect(mockApiGet).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('calls fetch when tab is visible and 30s interval fires', () => {
    vi.useFakeTimers();
    visibilitySpy.mockReturnValue('visible');

    render(<NotificationBell onNavigate={vi.fn()} />);

    // The initial mount call happens synchronously in the effect (visible)
    // Clear it so we only test the interval
    mockApiGet.mockClear();

    vi.advanceTimersByTime(30_000);

    expect(mockApiGet).toHaveBeenCalledWith('/notifications?unread=true');
    vi.useRealTimers();
  });

  it('calls fetch immediately when tab becomes visible via visibilitychange event', () => {
    // Start hidden
    visibilitySpy.mockReturnValue('hidden');

    render(<NotificationBell onNavigate={vi.fn()} />);

    // Initial fetch is skipped (hidden) — clear any calls
    mockApiGet.mockClear();

    // Tab becomes visible
    visibilitySpy.mockReturnValue('visible');
    document.dispatchEvent(new Event('visibilitychange'));

    expect(mockApiGet).toHaveBeenCalledWith('/notifications?unread=true');
  });

  it('removes visibilitychange listener on unmount', () => {
    const removeEventListenerSpy = vi.spyOn(document, 'removeEventListener');
    visibilitySpy.mockReturnValue('visible');

    const { unmount } = render(<NotificationBell onNavigate={vi.fn()} />);
    unmount();

    expect(removeEventListenerSpy).toHaveBeenCalledWith('visibilitychange', expect.any(Function));
    removeEventListenerSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Reconnect → OAuth dispatch
// ---------------------------------------------------------------------------

describe('NotificationBell — reconnect action dispatch', () => {
  function makeReconnectNotification(overrides: Partial<Notification> = {}): Notification {
    return {
      id: 'notif-reconnect',
      severity: 'error',
      title: 'notifications.needs_reauth_title',
      description: 'notifications.needs_reauth_desc',
      actionLabel: 'notifications.action_reconnect_account',
      actionUrl: '/accounts',
      params: { provider: 'google' },
      readAt: null,
      createdAt: new Date(Date.now() - 60_000).toISOString(),
      ...overrides,
    };
  }

  beforeEach(() => {
    sessionStorage.clear();
  });

  afterEach(() => {
    sessionStorage.clear();
  });

  it('calls reconnectAccount with the provider and sets calcloak_reconnect flag when action button is clicked', async () => {
    const user = userEvent.setup();
    const notification = makeReconnectNotification();

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/notifications?unread=true') return Promise.resolve({ unreadCount: 1, notifications: [] });
      if (path === '/notifications') return Promise.resolve({ unreadCount: 1, notifications: [notification] });
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<NotificationBell onNavigate={vi.fn()} />);

    // Open the panel
    const bell = await screen.findByRole('button', { name: /unread notification/ });
    await user.click(bell);

    // Wait for panel to load the notification
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'notifications.action_reconnect_account' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'notifications.action_reconnect_account' }));

    await waitFor(() => {
      // No accountId on this notification (older-style) — passed through as undefined
      expect(vi.mocked(reconnectAccount)).toHaveBeenCalledWith('google', undefined);
    });
    expect(sessionStorage.getItem('calcloak_reconnect')).toBe('1');
  });

  // reconnect identity guard: pass accountId through when the notification carries one
  it('calls reconnectAccount with the accountId when the notification params include it', async () => {
    const user = userEvent.setup();
    const notification = makeReconnectNotification({ params: { provider: 'google', accountId: 'acc-broken-1' } });

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/notifications?unread=true') return Promise.resolve({ unreadCount: 1, notifications: [] });
      if (path === '/notifications') return Promise.resolve({ unreadCount: 1, notifications: [notification] });
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<NotificationBell onNavigate={vi.fn()} />);

    const bell = await screen.findByRole('button', { name: /unread notification/ });
    await user.click(bell);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'notifications.action_reconnect_account' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'notifications.action_reconnect_account' }));

    await waitFor(() => {
      expect(vi.mocked(reconnectAccount)).toHaveBeenCalledWith('google', 'acc-broken-1');
    });
  });

  // Older notifications created before won't carry accountId — must not crash,
  // guard simply doesn't apply (same behavior as before this change).
  it('calls reconnectAccount with undefined accountId when the notification has no accountId param (older notifications)', async () => {
    const user = userEvent.setup();
    const notification = makeReconnectNotification(); // params: { provider: 'google' } — no accountId

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/notifications?unread=true') return Promise.resolve({ unreadCount: 1, notifications: [] });
      if (path === '/notifications') return Promise.resolve({ unreadCount: 1, notifications: [notification] });
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<NotificationBell onNavigate={vi.fn()} />);

    const bell = await screen.findByRole('button', { name: /unread notification/ });
    await user.click(bell);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'notifications.action_reconnect_account' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'notifications.action_reconnect_account' }));

    await waitFor(() => {
      expect(vi.mocked(reconnectAccount)).toHaveBeenCalledWith('google', undefined);
    });
  });

  it('falls back to onNavigate when the needs_reauth notification has no provider param', async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    const notification = makeReconnectNotification({ params: null });

    mockApiGet.mockImplementation((path: string) => {
      if (path === '/notifications?unread=true') return Promise.resolve({ unreadCount: 1, notifications: [] });
      if (path === '/notifications') return Promise.resolve({ unreadCount: 1, notifications: [notification] });
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });

    render(<NotificationBell onNavigate={onNavigate} />);

    const bell = await screen.findByRole('button', { name: /unread notification/ });
    await user.click(bell);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'notifications.action_reconnect_account' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'notifications.action_reconnect_account' }));

    await waitFor(() => {
      expect(onNavigate).toHaveBeenCalledWith('/accounts');
    });
    expect(vi.mocked(reconnectAccount)).not.toHaveBeenCalled();
  });
});
