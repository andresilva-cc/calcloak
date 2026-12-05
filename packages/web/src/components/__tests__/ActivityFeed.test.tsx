// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const count = params != null && 'count' in params ? Number(params['count']) : '';
      const map: Record<string, string> = {
        'dashboard.no_activity_title': 'No activity yet',
        'dashboard.no_activity_body': 'Synced events will appear here',
        'dashboard.show_more': 'Show more',
        'dashboard.events_synced_zero': 'No changes',
        'dashboard.events_created': `${count} created`,
        'dashboard.events_updated': `${count} updated`,
        'dashboard.events_deleted': `${count} deleted`,
        'dashboard.sync_failed': 'Sync failed',
        'sync_errors.auth_expired': 'Authentication expired — reconnect your account',
        'sync_errors.permission_denied': 'Calendar access denied — check permissions',
        'sync_errors.calendar_not_found': 'Calendar not found — it may have been deleted',
        'sync_errors.rate_limited': 'Too many requests — will retry automatically',
        'sync_errors.provider_unreachable': 'Calendar provider unreachable — will retry automatically',
        'sync_errors.provider_error': 'Calendar provider error — will retry automatically',
        'sync_errors.unknown_error': 'Sync failed — will retry automatically',
      };
      return map[key] ?? key;
    },
  }),
}));

// date-fns is used for relative time — mock it to return a stable value
vi.mock('date-fns', () => ({
  formatDistanceToNow: () => '2 minutes ago',
}));

vi.mock('date-fns/locale', () => ({
  enUS: {},
}));

vi.mock('../../lib/date-locales.js', () => ({
  DATE_FNS_LOCALES: {},
}));

import { ActivityFeed } from '../ActivityFeed.js';
import type { ActivityFeedEntry } from '../ActivityFeed.js';
import type { SyncHistoryEntry } from '@calcloak/shared/types';

afterEach(() => {
  cleanup();
});

function makeHistoryEntry(overrides: Partial<SyncHistoryEntry> = {}): SyncHistoryEntry {
  return {
    id: 'entry-1',
    direction: 'forward',
    trigger: 'poll',
    eventsProcessed: 1,
    eventsCreated: 1,
    eventsUpdated: 0,
    eventsDeleted: 0,
    outcome: 'success',
    errorSummary: null,
    startedAt: '2026-01-01T10:00:00.000Z',
    completedAt: '2026-01-01T10:01:00.000Z',
    durationMs: 60000,
    ...overrides,
  };
}

function makeEntry(
  srcName: string,
  destName: string,
  overrides: Partial<SyncHistoryEntry> = {},
): ActivityFeedEntry {
  return {
    historyEntry: makeHistoryEntry(overrides),
    srcName,
    destName,
  };
}

describe('ActivityFeed — loading state', () => {
  it('renders skeleton rows when loading', () => {
    const { container } = render(
      <ActivityFeed
        entries={[]}
        loading={true}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    // Skeleton elements are rendered as placeholders
    const skeletons = container.querySelectorAll('[class*="animate-pulse"], [class*="skeleton"]');
    // There should be multiple skeleton elements (4 rows × multiple per row)
    expect(skeletons.length).toBeGreaterThan(0);
  });

  it('does not show the empty state message when loading', () => {
    render(
      <ActivityFeed
        entries={[]}
        loading={true}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.queryByText('No activity yet')).not.toBeInTheDocument();
  });
});

describe('ActivityFeed — empty state', () => {
  it('shows empty state message when entries are empty and not loading', () => {
    render(
      <ActivityFeed
        entries={[]}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('No activity yet')).toBeInTheDocument();
    expect(screen.getByText('Synced events will appear here')).toBeInTheDocument();
  });
});

describe('ActivityFeed — populated state', () => {
  it('renders entries with mapping name', () => {
    const entries = [
      makeEntry('Personal', 'Work'),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Personal')).toBeInTheDocument();
    expect(screen.getByText('Work')).toBeInTheDocument();
  });

  it('renders event count for a successful entry with created events', () => {
    const entries = [
      makeEntry('Personal', 'Work', { eventsCreated: 3 }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('3 created')).toBeInTheDocument();
  });

  it('renders "No changes" for a successful entry with no event changes', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        eventsCreated: 0,
        eventsUpdated: 0,
        eventsDeleted: 0,
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('No changes')).toBeInTheDocument();
  });

  it('renders error summary for a failed entry', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'Token expired',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Token expired')).toBeInTheDocument();
  });

  it('renders "Sync failed" fallback for a failed entry without errorSummary', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: null,
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Sync failed')).toBeInTheDocument();
  });

  it('renders multiple entries', () => {
    const entries = [
      { ...makeEntry('Cal A', 'Cal B'), historyEntry: { ...makeHistoryEntry(), id: 'e1' } },
      { ...makeEntry('Cal C', 'Cal D'), historyEntry: { ...makeHistoryEntry(), id: 'e2' } },
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getAllByRole('listitem').length).toBe(2);
  });
});

describe('ActivityFeed — Show more button', () => {
  it('shows "Show more" button when hasMore is true', () => {
    render(
      <ActivityFeed
        entries={[makeEntry('A', 'B')]}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={true}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByRole('button', { name: /Show more/i })).toBeInTheDocument();
  });

  it('hides "Show more" button when hasMore is false', () => {
    render(
      <ActivityFeed
        entries={[makeEntry('A', 'B')]}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.queryByRole('button', { name: /Show more/i })).not.toBeInTheDocument();
  });

  it('calls onShowMore when "Show more" button is clicked', async () => {
    const user = userEvent.setup();
    const onShowMore = vi.fn();
    render(
      <ActivityFeed
        entries={[makeEntry('A', 'B')]}
        loading={false}
        loadingMore={false}
        onShowMore={onShowMore}
        hasMore={true}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    await user.click(screen.getByRole('button', { name: /Show more/i }));
    expect(onShowMore).toHaveBeenCalledOnce();
  });

  it('shows spinner and disables button when loadingMore is true', () => {
    render(
      <ActivityFeed
        entries={[makeEntry('A', 'B')]}
        loading={false}
        loadingMore={true}
        onShowMore={vi.fn()}
        hasMore={true}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    // When loadingMore, the button shows a spinner (Loader2 icon) instead of text
    const btn = screen.getByRole('button');
    expect(btn).toBeDisabled();
    // "Show more" text should not be visible (spinner replaces it)
    expect(screen.queryByText('Show more')).not.toBeInTheDocument();
  });

  it('shows "Show more" text and is not disabled when hasMore and not loadingMore', () => {
    render(
      <ActivityFeed
        entries={[makeEntry('A', 'B')]}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={true}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    const btn = screen.getByRole('button', { name: /Show more/i });
    expect(btn).not.toBeDisabled();
  });
});

describe('ActivityFeed — new-entry highlight (isNew / feed-row-enter)', () => {
  it('adds feed-row-enter class to entries whose id is in newEntryIds', () => {
    const entries = [
      { ...makeEntry('New Src', 'New Dst'), historyEntry: { ...makeHistoryEntry(), id: 'new-id' } },
      { ...makeEntry('Old Src', 'Old Dst'), historyEntry: { ...makeHistoryEntry(), id: 'old-id' } },
    ];
    const newEntryIds = new Set(['new-id']);

    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={newEntryIds}
      />,
    );

    const listItems = screen.getAllByRole('listitem');
    expect(listItems[0]).toHaveClass('feed-row-enter');
    expect(listItems[1]).not.toHaveClass('feed-row-enter');
  });

  it('does not add feed-row-enter when newEntryIds is empty', () => {
    const entries = [
      { ...makeEntry('Src', 'Dst'), historyEntry: { ...makeHistoryEntry(), id: 'some-id' } },
    ];

    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );

    const listItem = screen.getByRole('listitem');
    expect(listItem).not.toHaveClass('feed-row-enter');
  });
});

describe('ActivityFeed — error code mapping', () => {
  it('translates auth_expired error code to friendly message', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'auth_expired',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Authentication expired — reconnect your account')).toBeInTheDocument();
  });

  it('translates permission_denied error code to friendly message', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'permission_denied',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Calendar access denied — check permissions')).toBeInTheDocument();
  });

  it('translates unknown_error error code to friendly message', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'unknown_error',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Sync failed — will retry automatically')).toBeInTheDocument();
  });

  it('translates calendar_not_found error code to friendly message', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'calendar_not_found',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Calendar not found — it may have been deleted')).toBeInTheDocument();
  });

  it('translates rate_limited error code to friendly message', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'rate_limited',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Too many requests — will retry automatically')).toBeInTheDocument();
  });

  it('translates provider_unreachable error code to friendly message', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'provider_unreachable',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Calendar provider unreachable — will retry automatically')).toBeInTheDocument();
  });

  it('translates provider_error error code to friendly message', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'provider_error',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Calendar provider error — will retry automatically')).toBeInTheDocument();
  });

  it('displays raw error message as-is for unrecognised (legacy) errorSummary', () => {
    const entries = [
      makeEntry('Personal', 'Work', {
        outcome: 'failed',
        errorSummary: 'Token has been expired or revoked',
      }),
    ];
    render(
      <ActivityFeed
        entries={entries}
        loading={false}
        loadingMore={false}
        onShowMore={vi.fn()}
        hasMore={false}
        language="en-US"
        newEntryIds={new Set()}
      />,
    );
    expect(screen.getByText('Token has been expired or revoked')).toBeInTheDocument();
  });
});
