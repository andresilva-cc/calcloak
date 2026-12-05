// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { cleanup, render, screen, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      const map: Record<string, string> = {
        'dashboard.pulse_healthy': 'All synced',
        'dashboard.pulse_warning': 'Warning',
        'dashboard.pulse_error': 'Error',
        'dashboard.pulse_empty': 'No mappings yet',
        'dashboard.pulse_first_sync_pending': 'First sync pending',
        'dashboard.pulse_first_sync_pending_sub': 'Your first sync is on its way.',
        'dashboard.pulse_healthy_tagline': `Last synced ${params != null && 'time' in params ? String(params['time']) : ''} — all good.`,
        'dashboard.pulse_accounts': 'accounts',
        'dashboard.pulse_mappings': 'mappings',
        'dashboard.pulse_events': 'events',
        'mappings.new_mapping': 'New mapping',
        'dashboard.sync_now': 'Sync now',
        'dashboard.syncing': 'Syncing…',
        'dashboard.sync_cooldown': `Wait ${params != null && 'secs' in params ? Number(params['secs']) : ''}s`,
        'dashboard.sync_cooldown_button_label': 'Sync queued',
        'dashboard.sync_cooldown_announcement': 'Sync queued, available again in about a minute.',
      };
      return map[key] ?? key;
    },
  }),
}));

import { SyncPulse } from '../SyncPulse.js';
import type { SyncPulseProps } from '../SyncPulse.js';

afterEach(() => {
  cleanup();
});

function makeProps(overrides: Partial<SyncPulseProps> = {}): SyncPulseProps {
  return {
    state: 'healthy',
    accountCount: 2,
    mappingCount: 3,
    eventCount: 10,
    syncing: false,
    syncCooldown: false,
    syncCooldownSecs: 0,
    dotAcknowledge: false,
    onSyncNow: vi.fn(),
    onAddMapping: vi.fn(),
    ...overrides,
  };
}

describe('SyncPulse — status text per state', () => {
  it('shows "All synced" for healthy state', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy' })} />);
    expect(screen.getByText('All synced')).toBeInTheDocument();
  });

  it('shows "Warning" for warning state', () => {
    render(<SyncPulse {...makeProps({ state: 'warning' })} />);
    expect(screen.getByText('Warning')).toBeInTheDocument();
  });

  it('shows "Error" for error state', () => {
    render(<SyncPulse {...makeProps({ state: 'error' })} />);
    expect(screen.getByText('Error')).toBeInTheDocument();
  });

  it('shows "No mappings yet" for empty state', () => {
    render(<SyncPulse {...makeProps({ state: 'empty' })} />);
    expect(screen.getByText('No mappings yet')).toBeInTheDocument();
  });
});

describe('SyncPulse — summary line', () => {
  it('shows account/mapping/event counts when state is healthy', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', accountCount: 2, mappingCount: 3, eventCount: 10 })} />);
    expect(screen.getByText(/2/)).toBeInTheDocument();
    expect(screen.getByText(/accounts/)).toBeInTheDocument();
    expect(screen.getByText(/mappings/)).toBeInTheDocument();
    expect(screen.getByText(/events/)).toBeInTheDocument();
  });

  it('shows counts for warning state', () => {
    render(<SyncPulse {...makeProps({ state: 'warning' })} />);
    const summary = screen.getByText(/accounts/);
    expect(summary).toBeInTheDocument();
  });

  it('shows counts for error state', () => {
    render(<SyncPulse {...makeProps({ state: 'error' })} />);
    expect(screen.getByText(/accounts/)).toBeInTheDocument();
  });

  it('hides summary line for empty state', () => {
    render(<SyncPulse {...makeProps({ state: 'empty' })} />);
    // The summary paragraph shows "N accounts · N mappings · N events" — it should not be rendered
    expect(screen.queryByText(/accounts/)).not.toBeInTheDocument();
    // "mappings" appears in the status text "No mappings yet" — query for the summary paragraph directly
    const paragraphs = document.querySelectorAll('p');
    const summaryEl = Array.from(paragraphs).find(p => p.textContent?.includes('accounts'));
    expect(summaryEl).toBeUndefined();
    expect(screen.queryByText(/events/)).not.toBeInTheDocument();
  });
});

describe('SyncPulse — buttons', () => {
  it('renders both Sync now and New mapping buttons when not empty', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy' })} />);
    expect(screen.getByRole('button', { name: /Sync now/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New mapping/i })).toBeInTheDocument();
  });

  it('renders only New mapping button when empty', () => {
    render(<SyncPulse {...makeProps({ state: 'empty' })} />);
    expect(screen.queryByRole('button', { name: /Sync now/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New mapping/i })).toBeInTheDocument();
  });

  it('calls onAddMapping when New mapping button is clicked', async () => {
    const user = userEvent.setup();
    const onAddMapping = vi.fn();
    render(<SyncPulse {...makeProps({ state: 'healthy', onAddMapping })} />);
    await user.click(screen.getByRole('button', { name: /New mapping/i }));
    expect(onAddMapping).toHaveBeenCalledOnce();
  });

  it('calls onSyncNow when Sync now button is clicked', async () => {
    const user = userEvent.setup();
    const onSyncNow = vi.fn();
    render(<SyncPulse {...makeProps({ state: 'healthy', onSyncNow })} />);
    await user.click(screen.getByRole('button', { name: /Sync now/i }));
    expect(onSyncNow).toHaveBeenCalledOnce();
  });

  it('calls onAddMapping when New mapping button is clicked in empty state', async () => {
    const user = userEvent.setup();
    const onAddMapping = vi.fn();
    render(<SyncPulse {...makeProps({ state: 'empty', onAddMapping })} />);
    await user.click(screen.getByRole('button', { name: /New mapping/i }));
    expect(onAddMapping).toHaveBeenCalledOnce();
  });
});

describe('SyncPulse — syncing state', () => {
  it('Sync now button is disabled while syncing', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', syncing: true })} />);
    const btn = screen.getByRole('button', { name: /Syncing/i });
    expect(btn).toBeDisabled();
  });

  it('shows spinner text "Syncing…" while syncing', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', syncing: true })} />);
    expect(screen.getByText('Syncing…')).toBeInTheDocument();
  });

  it('Sync now button shows "Sync now" when not syncing and not on cooldown', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', syncing: false, syncCooldown: false })} />);
    expect(screen.getByRole('button', { name: /Sync now/i })).toBeInTheDocument();
  });
});

describe('SyncPulse — cooldown state', () => {
  it('shows countdown text when on cooldown', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 15 })} />);
    expect(screen.getByText(/Wait 15s/i)).toBeInTheDocument();
  });

  it('Sync now button is disabled during cooldown', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 5 })} />);
    const btn = screen.getByRole('button', { name: /Sync queued/i });
    expect(btn).toBeDisabled();
  });
});

describe('SyncPulse — issue description', () => {
  it('renders issue description for warning state', () => {
    render(<SyncPulse {...makeProps({ state: 'warning', issueDescription: 'Token expired' })} />);
    expect(screen.getByText('Token expired')).toBeInTheDocument();
  });

  it('renders issue description for error state', () => {
    render(<SyncPulse {...makeProps({ state: 'error', issueDescription: 'Sync failed 3 times' })} />);
    expect(screen.getByText('Sync failed 3 times')).toBeInTheDocument();
  });

  it('does not render issue description when state is healthy', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', issueDescription: 'Should not appear' })} />);
    expect(screen.queryByText('Should not appear')).not.toBeInTheDocument();
  });

  it('does not render issue description when undefined', () => {
    render(<SyncPulse {...makeProps({ state: 'warning', issueDescription: undefined })} />);
    // No extra paragraph below status text
    const paragraphs = document.querySelectorAll('p');
    // Summary line paragraph exists, but no issue description paragraph
    Array.from(paragraphs).forEach((p) => {
      expect(p.textContent).not.toBe('');
    });
  });
});

describe('SyncPulse — a11y cooldown (WCAG 4.1.3)', () => {
  it('button has static accessible name "Sync queued" during cooldown', () => {
    render(
      <SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 42 })} />,
    );
    const btn = screen.getByRole('button', { name: 'Sync queued' });
    expect(btn).toBeInTheDocument();
    expect(btn).toHaveAttribute('aria-label', 'Sync queued');
  });

  it('accessible name does NOT contain the changing second count during cooldown', () => {
    const { rerender } = render(
      <SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 30 })} />,
    );
    const btn = screen.getByRole('button', { name: 'Sync queued' });
    expect(btn).toHaveAttribute('aria-label', 'Sync queued');

    // Simulate tick — secs changes but aria-label must stay static
    rerender(
      <SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 29 })} />,
    );
    // Button accessible name must not contain the second count
    expect(btn).toHaveAttribute('aria-label', 'Sync queued');
    expect(btn).not.toHaveAttribute('aria-label', 'Wait 29s');
    expect(btn).not.toHaveAttribute('aria-label', 'Wait 30s');
  });

  it('countdown seconds are visible but aria-hidden during cooldown', () => {
    render(
      <SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 15 })} />,
    );
    const countdownSpan = screen.getByText('Wait 15s');
    expect(countdownSpan).toHaveAttribute('aria-hidden', 'true');
  });

  it('polite live region announces once when cooldown starts', () => {
    const { rerender } = render(
      <SyncPulse {...makeProps({ state: 'healthy', syncCooldown: false, syncCooldownSecs: 0 })} />,
    );
    // No announcement yet
    const liveRegion = document.querySelector('[role="status"][aria-live="polite"].sr-only');
    expect(liveRegion?.textContent).toBe('');

    // Transition to cooldown
    act(() => {
      rerender(
        <SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 60 })} />,
      );
    });
    expect(liveRegion?.textContent).toBe('Sync queued, available again in about a minute.');

    // Further ticks must NOT re-announce
    act(() => {
      rerender(
        <SyncPulse {...makeProps({ state: 'healthy', syncCooldown: true, syncCooldownSecs: 59 })} />,
      );
    });
    expect(liveRegion?.textContent).toBe('Sync queued, available again in about a minute.');
  });

  it('no announcement when cooldown is false on mount', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', syncCooldown: false })} />);
    const liveRegion = document.querySelector('[role="status"][aria-live="polite"].sr-only');
    expect(liveRegion?.textContent ?? '').toBe('');
  });
});

describe('SyncPulse — first_sync_pending state', () => {
  it('shows first_sync_pending status text', () => {
    render(<SyncPulse {...makeProps({ state: 'first_sync_pending' })} />);
    expect(screen.getByText('First sync pending')).toBeInTheDocument();
  });

  it('shows first_sync_pending sub-label', () => {
    render(<SyncPulse {...makeProps({ state: 'first_sync_pending' })} />);
    expect(screen.getByText('Your first sync is on its way.')).toBeInTheDocument();
  });

  it('renders Sync now and New mapping buttons in first_sync_pending state', () => {
    render(<SyncPulse {...makeProps({ state: 'first_sync_pending' })} />);
    expect(screen.getByRole('button', { name: /Sync now/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /New mapping/i })).toBeInTheDocument();
  });

  it('shows summary counts in first_sync_pending state', () => {
    render(<SyncPulse {...makeProps({ state: 'first_sync_pending', mappingCount: 1 })} />);
    expect(screen.getByText(/mappings/)).toBeInTheDocument();
  });
});

describe('SyncPulse — healthy tagline', () => {
  it('shows last-synced tagline with human-readable relative time when state is healthy and lastSyncedAt is provided', () => {
    // DashboardPage formats lastSyncedAt before passing to SyncPulse;
    // simulate by passing an already-formatted relative time string.
    render(<SyncPulse {...makeProps({ state: 'healthy', lastSyncedAt: 'about 1 hour ago' })} />);
    expect(screen.getByText(/last synced .*ago.*all good/i)).toBeInTheDocument();
  });

  it('tagline does not contain a raw ISO timestamp', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', lastSyncedAt: 'about 1 hour ago' })} />);
    const tagline = screen.getByText(/all good/i);
    // Must not render a raw ISO date like "2026-01-01T10:00:00Z"
    expect(tagline.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('does not show tagline when lastSyncedAt is null', () => {
    render(<SyncPulse {...makeProps({ state: 'healthy', lastSyncedAt: null })} />);
    expect(screen.queryByText(/all good/i)).not.toBeInTheDocument();
  });

  it('does not show healthy tagline when state is warning', () => {
    render(<SyncPulse {...makeProps({ state: 'warning', lastSyncedAt: 'about 1 hour ago' })} />);
    expect(screen.queryByText(/all good/i)).not.toBeInTheDocument();
  });
});
