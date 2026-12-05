// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';

import type { Notification } from '../NotificationItem.js';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('../../lib/date-locales.js', () => ({
  DATE_FNS_LOCALES: {},
}));

// Must import after mocks
import { NotificationItem } from '../NotificationItem.js';

function makeNotification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: 'notif-1',
    severity: 'info',
    title: 'notifications.test_title',
    description: 'notifications.test_desc',
    actionLabel: null,
    actionUrl: null,
    params: null,
    readAt: null,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    ...overrides,
  };
}

describe('NotificationItem — structure', () => {
  it('has no container with role="button" wrapping the buttons', () => {
    render(
      <NotificationItem
        notification={makeNotification()}
        onMarkRead={vi.fn()}
        onNavigate={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const roleButtons = document.querySelectorAll('[role="button"]');
    expect(roleButtons.length).toBe(0);
  });

  it('renders at least 2 independent <button> elements (primary action + dismiss)', () => {
    render(
      <NotificationItem
        notification={makeNotification()}
        onMarkRead={vi.fn()}
        onNavigate={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBeGreaterThanOrEqual(2);
  });

  it('renders 3 buttons when actionLabel and actionUrl are set', () => {
    render(
      <NotificationItem
        notification={makeNotification({ actionLabel: 'notifications.view', actionUrl: '/mappings' })}
        onMarkRead={vi.fn()}
        onNavigate={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const buttons = screen.getAllByRole('button');
    expect(buttons.length).toBe(3);
  });

  it('dismiss button has an accessible name', () => {
    render(
      <NotificationItem
        notification={makeNotification()}
        onMarkRead={vi.fn()}
        onNavigate={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const dismissBtn = screen.getByRole('button', { name: 'notifications.dismiss_aria' });
    expect(dismissBtn).toBeInTheDocument();
  });
});

describe('NotificationItem — dismiss button keyboard visibility', () => {
  it('dismiss button has focus-visible:opacity-100 class so it appears on keyboard focus', () => {
    render(
      <NotificationItem
        notification={makeNotification()}
        onMarkRead={vi.fn()}
        onNavigate={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const dismissBtn = screen.getByRole('button', { name: 'notifications.dismiss_aria' });
    expect(dismissBtn.className).toContain('focus-visible:opacity-100');
  });

  it('dismiss button has group-focus-within:opacity-100 class so it appears when group receives focus', () => {
    render(
      <NotificationItem
        notification={makeNotification()}
        onMarkRead={vi.fn()}
        onNavigate={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    const dismissBtn = screen.getByRole('button', { name: 'notifications.dismiss_aria' });
    expect(dismissBtn.className).toContain('group-focus-within:opacity-100');
  });
});

describe('NotificationItem — dismiss behavior', () => {
  it('clicking dismiss calls onDismiss with the notification id', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    const onMarkRead = vi.fn();
    const onNavigate = vi.fn();

    render(
      <NotificationItem
        notification={makeNotification()}
        onMarkRead={onMarkRead}
        onNavigate={onNavigate}
        onDismiss={onDismiss}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'notifications.dismiss_aria' }));
    expect(onDismiss).toHaveBeenCalledOnce();
    expect(onDismiss).toHaveBeenCalledWith('notif-1');
  });

  it('clicking dismiss does NOT call onMarkRead or onNavigate', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();
    const onMarkRead = vi.fn();
    const onNavigate = vi.fn();

    render(
      <NotificationItem
        notification={makeNotification({ actionUrl: '/mappings' })}
        onMarkRead={onMarkRead}
        onNavigate={onNavigate}
        onDismiss={onDismiss}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'notifications.dismiss_aria' }));
    expect(onMarkRead).not.toHaveBeenCalled();
    expect(onNavigate).not.toHaveBeenCalled();
  });
});

describe('NotificationItem — primary action behavior', () => {
  it('clicking the primary button calls onMarkRead for an unread notification', async () => {
    const user = userEvent.setup();
    const onMarkRead = vi.fn();

    render(
      <NotificationItem
        notification={makeNotification({ readAt: null })}
        onMarkRead={onMarkRead}
        onNavigate={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    // Primary button contains the title text rendered by the t() mock (returns key)
    const primaryBtn = screen.getByRole('button', { name: /notifications\.test_title/i });
    await user.click(primaryBtn);
    expect(onMarkRead).toHaveBeenCalledWith('notif-1');
  });

  it('clicking the primary button does NOT call onDismiss', async () => {
    const user = userEvent.setup();
    const onDismiss = vi.fn();

    render(
      <NotificationItem
        notification={makeNotification()}
        onMarkRead={vi.fn()}
        onNavigate={vi.fn()}
        onDismiss={onDismiss}
      />,
    );
    const primaryBtn = screen.getByRole('button', { name: /notifications\.test_title/i });
    await user.click(primaryBtn);
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('clicking the action label button calls onMarkRead and navigates', async () => {
    const user = userEvent.setup();
    const onMarkRead = vi.fn();
    const onNavigate = vi.fn();

    render(
      <NotificationItem
        notification={makeNotification({ actionLabel: 'notifications.view', actionUrl: '/mappings' })}
        onMarkRead={onMarkRead}
        onNavigate={onNavigate}
        onDismiss={vi.fn()}
      />,
    );
    // Action button is found by its accessible name (the translated label key)
    const actionBtn = screen.getByRole('button', { name: 'notifications.view' });
    await user.click(actionBtn);
    expect(onMarkRead).toHaveBeenCalledWith('notif-1');
    expect(onNavigate).toHaveBeenCalledWith('/mappings', expect.objectContaining({ id: 'notif-1' }));
  });
});
