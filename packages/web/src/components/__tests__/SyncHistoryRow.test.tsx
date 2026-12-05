// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const map: Record<string, string> = {
        'dashboard.history_processed': 'processed',
        'dashboard.history_created': 'created',
        'dashboard.history_updated': 'updated',
        'dashboard.history_deleted': 'deleted',
        'dashboard.history_no_changes': 'No changes',
        'dashboard.history_success': 'Success',
        'dashboard.history_failed': 'Failed',
        'dashboard.history_trigger_poll': 'Poll',
        'dashboard.history_trigger_webhook': 'Webhook',
        'dashboard.history_trigger_manual': 'Manual',
        'dashboard.history_trigger_scheduled': 'Scheduled',
        'dashboard.history_direction_forward': 'Forward',
        'dashboard.history_direction_reverse': 'Reverse',
        'sync_errors.auth_expired': 'Authentication expired — reconnect your account',
        'sync_errors.permission_denied': 'Calendar access denied — check permissions',
        'sync_errors.calendar_not_found': 'Calendar not found — it may have been deleted',
        'sync_errors.rate_limited': 'Too many requests — will retry automatically',
        'sync_errors.provider_unreachable': 'Calendar provider unreachable — will retry automatically',
        'sync_errors.provider_error': 'Calendar provider error — will retry automatically',
        'sync_errors.unknown_error': 'Sync failed — will retry automatically',
        'sync_errors.cleanup_partial_failure': 'Some busy blocks could not be removed',
      };
      return map[key] ?? key;
    },
    i18n: { language: 'en-US' },
  }),
}));

vi.mock('date-fns', () => ({
  format: () => 'Jan 1, 10:00:00',
  formatDistanceToNow: () => '2 minutes ago',
}));

vi.mock('date-fns/locale', () => ({
  enUS: {},
}));

vi.mock('../../lib/date-locales.js', () => ({
  DATE_FNS_LOCALES: {},
}));

import { SyncHistoryRow } from '../SyncHistoryRow.js';
import type { SyncHistoryEntry } from '@calcloak/shared/types';

afterEach(() => {
  cleanup();
});

function makeEntry(overrides: Partial<SyncHistoryEntry> = {}): SyncHistoryEntry {
  return {
    id: 'entry-1',
    direction: 'forward',
    trigger: 'poll',
    eventsProcessed: 0,
    eventsCreated: 0,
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

describe('SyncHistoryRow — known error codes', () => {
  it('translates auth_expired to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'auth_expired' })} />);
    expect(screen.getByText('Authentication expired — reconnect your account')).toBeInTheDocument();
  });

  it('translates permission_denied to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'permission_denied' })} />);
    expect(screen.getByText('Calendar access denied — check permissions')).toBeInTheDocument();
  });

  it('translates calendar_not_found to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'calendar_not_found' })} />);
    expect(screen.getByText('Calendar not found — it may have been deleted')).toBeInTheDocument();
  });

  it('translates rate_limited to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'rate_limited' })} />);
    expect(screen.getByText('Too many requests — will retry automatically')).toBeInTheDocument();
  });

  it('translates provider_unreachable to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'provider_unreachable' })} />);
    expect(screen.getByText('Calendar provider unreachable — will retry automatically')).toBeInTheDocument();
  });

  it('translates provider_error to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'provider_error' })} />);
    expect(screen.getByText('Calendar provider error — will retry automatically')).toBeInTheDocument();
  });

  it('translates unknown_error to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'unknown_error' })} />);
    expect(screen.getByText('Sync failed — will retry automatically')).toBeInTheDocument();
  });

  it('translates cleanup_partial_failure to a friendly message', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'cleanup_partial_failure' })} />);
    expect(screen.getByText('Some busy blocks could not be removed')).toBeInTheDocument();
  });
});

describe('SyncHistoryRow — unknown/legacy raw error strings', () => {
  it('renders a legacy raw error string as-is', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: '3 busy block(s) could not be deleted' })} />);
    expect(screen.getByText('3 busy block(s) could not be deleted')).toBeInTheDocument();
  });

  it('renders an arbitrary unrecognised error summary as-is', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'failed', errorSummary: 'Token has been expired or revoked' })} />);
    expect(screen.getByText('Token has been expired or revoked')).toBeInTheDocument();
  });
});

describe('SyncHistoryRow — no error summary', () => {
  it('does not render an error line when errorSummary is null', () => {
    render(<SyncHistoryRow entry={makeEntry({ outcome: 'success', errorSummary: null })} />);
    expect(screen.queryByText(/error/i)).not.toBeInTheDocument();
  });
});
