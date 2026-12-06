import { Plus, RefreshCw } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from './ui/button.js';
import { Spinner } from './ui/spinner.js';

export interface SyncPulseProps {
  state: 'healthy' | 'warning' | 'error' | 'empty' | 'first_sync_pending';
  issueDescription?: string;
  accountCount: number;
  mappingCount: number;
  eventCount: number;
  lastSyncedAt?: string | null;
  syncing: boolean;
  syncCooldown: boolean;
  syncCooldownSecs: number;
  dotAcknowledge: boolean;
  onSyncNow: () => void;
  onAddMapping: () => void;
}

const DOT_STYLES: Record<
  'healthy' | 'warning' | 'error' | 'first_sync_pending',
  { bg: string; shadow: string }
> = {
  healthy: {
    bg: 'bg-success',
    shadow: 'var(--shadow-dot-healthy)',
  },
  warning: {
    bg: 'bg-warning',
    shadow: 'var(--shadow-dot-warning)',
  },
  error: {
    bg: 'bg-error',
    shadow: 'var(--shadow-dot-error)',
  },
  first_sync_pending: {
    bg: 'bg-warning',
    shadow: 'var(--shadow-dot-warning)',
  },
};

export function SyncPulse({
  state,
  issueDescription,
  accountCount,
  mappingCount,
  eventCount,
  lastSyncedAt,
  syncing,
  syncCooldown,
  syncCooldownSecs,
  dotAcknowledge,
  onSyncNow,
  onAddMapping,
}: SyncPulseProps): React.ReactElement {
  const { t: tTyped } = useTranslation();
  // Cast to loose type to allow new i18n keys not yet in the locale file
  const t = tTyped as unknown as (key: string, options?: Record<string, unknown>) => string;

  // One-shot announcement when cooldown starts (fires once on transition into cooldown)
  const [cooldownAnnouncement, setCooldownAnnouncement] = useState('');
  const prevCooldown = useRef(syncCooldown);

  useEffect(() => {
    if (syncCooldown && !prevCooldown.current) {
      setCooldownAnnouncement(t('dashboard.sync_cooldown_announcement'));
    }
    if (!syncCooldown && prevCooldown.current) {
      setCooldownAnnouncement('');
    }
    prevCooldown.current = syncCooldown;
  }, [syncCooldown, t]);

  const statusText = {
    healthy: t('dashboard.pulse_healthy'),
    warning: t('dashboard.pulse_warning'),
    error: t('dashboard.pulse_error'),
    empty: t('dashboard.pulse_empty'),
    first_sync_pending: t('dashboard.pulse_first_sync_pending'),
  }[state];

  const dotConfig = state !== 'empty' ? DOT_STYLES[state] : null;

  return (
    <div className="rounded-xl border border-subtle bg-surface px-6 py-8 sm:px-8 sm:py-10 text-center gradient-border-hover">
      {/* Status line */}
      <div role="status" aria-live="polite" className="flex items-center justify-center gap-3">
        {dotConfig !== null && (
          <span
            aria-hidden="true"
            className={[
              'inline-block h-2.5 w-2.5 rounded-full shrink-0',
              dotConfig.bg,
              state === 'healthy' ? 'animate-pulse-slow' : '',
              dotAcknowledge ? 'animate-[dot-acknowledge_400ms_ease-out]' : '',
            ].filter(Boolean).join(' ')}
            style={{ boxShadow: dotConfig.shadow }}
          />
        )}
        <span className={[
          'text-xs font-semibold uppercase tracking-[0.08em] font-heading',
          ({ healthy: 'text-success', warning: 'text-warning', error: 'text-error', empty: 'text-secondary', first_sync_pending: 'text-warning' } as const)[state],
        ].join(' ')}
        >
          {statusText}
        </span>
      </div>

      {/* Warning/error description */}
      {(state === 'warning' || state === 'error') && issueDescription !== undefined && (
        <p className={[
          'mt-1.5 text-sm',
          state === 'warning' ? 'text-warning' : 'text-error',
        ].join(' ')}
        >
          {issueDescription}
        </p>
      )}

      {/* First sync pending description */}
      {state === 'first_sync_pending' && (
        <p className="mt-1.5 text-sm text-warning">
          {t('dashboard.pulse_first_sync_pending_sub')}
        </p>
      )}

      {/* Healthy tagline with last-synced time */}
      {state === 'healthy' && lastSyncedAt != null && (
        <p className="mt-1.5 text-sm text-secondary">
          {t('dashboard.pulse_healthy_tagline', { time: lastSyncedAt })}
        </p>
      )}

      {/* Summary line — hidden for empty state */}
      {state !== 'empty' && (
        <p className="mt-3 text-sm text-secondary">
          {accountCount}
          {' '}
          {t('dashboard.pulse_accounts')}
          {' · '}
          {mappingCount}
          {' '}
          {t('dashboard.pulse_mappings')}
          {' · '}
          {eventCount}
          {' '}
          {t('dashboard.pulse_events')}
        </p>
      )}

      {/* Button row */}
      {state === 'empty'
        ? (
            <div className="mt-6">
              <Button
                variant="primary"
                size="default"
                onClick={onAddMapping}
                className="w-full sm:w-auto"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t('mappings.new_mapping')}</span>
              </Button>
            </div>
          )
        : (
            <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
              <Button
                variant="default"
                size="default"
                onClick={onSyncNow}
                disabled={syncing || syncCooldown}
                aria-label={syncCooldown ? t('dashboard.sync_cooldown_button_label') : undefined}
                className="w-full sm:w-auto"
              >
                {syncing
                  ? (
                      <>
                        <Spinner size="sm" />
                        <span>{t('dashboard.syncing')}</span>
                      </>
                    )
                  : syncCooldown
                    ? (
                        <>
                          <RefreshCw className="h-4 w-4" aria-hidden="true" />
                          {/* aria-hidden keeps changing seconds out of accessible name */}
                          <span aria-hidden="true">{t('dashboard.sync_cooldown', { secs: syncCooldownSecs })}</span>
                        </>
                      )
                    : (
                        <>
                          <RefreshCw className="h-4 w-4" aria-hidden="true" />
                          <span>{t('dashboard.sync_now')}</span>
                        </>
                      )}
              </Button>
              {/* One-shot sr-only announcement when cooldown starts */}
              <span
                role="status"
                aria-live="polite"
                aria-atomic="true"
                className="sr-only"
              >
                {cooldownAnnouncement}
              </span>
              <Button
                variant="primary"
                size="default"
                onClick={onAddMapping}
                className="w-full sm:w-auto"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                <span>{t('mappings.new_mapping')}</span>
              </Button>
            </div>
          )}
    </div>
  );
}
