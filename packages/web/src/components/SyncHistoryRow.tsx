import { ArrowLeft, ArrowRight } from 'lucide-react';
import type React from 'react';
import { format, formatDistanceToNow } from 'date-fns';
import { enUS } from 'date-fns/locale';
import { useTranslation } from 'react-i18next';

import type { SyncHistoryEntry } from '@calcloak/shared/types';

import { DATE_FNS_LOCALES } from '../lib/date-locales.js';
import { SYNC_ERROR_KEY_MAP } from '../lib/syncErrors.js';
import { Badge } from './ui/badge.js';

export type { SyncHistoryEntry };

interface SyncHistoryRowProps {
  entry: SyncHistoryEntry;
}

export function SyncHistoryRow({ entry }: SyncHistoryRowProps): React.ReactElement {
  const { t, i18n } = useTranslation();
  const dateFnsLocale = DATE_FNS_LOCALES[i18n.language] ?? enUS;
  const date = new Date(entry.startedAt);
  const absoluteTime = format(date, 'MMM d, HH:mm:ss', { locale: dateFnsLocale });
  const relativeTime = formatDistanceToNow(date, {
    addSuffix: true,
    locale: dateFnsLocale,
  });

  // Build stats line — only non-zero counts
  const statParts: string[] = [];
  if (entry.eventsProcessed > 0) {
    statParts.push(t('dashboard.history_processed', { count: entry.eventsProcessed }));
  }
  if (entry.eventsCreated > 0) {
    statParts.push(t('dashboard.history_created', { count: entry.eventsCreated }));
  }
  if (entry.eventsUpdated > 0) {
    statParts.push(t('dashboard.history_updated', { count: entry.eventsUpdated }));
  }
  if (entry.eventsDeleted > 0) {
    statParts.push(t('dashboard.history_deleted', { count: entry.eventsDeleted }));
  }
  const statsLine = statParts.length > 0 ? statParts.join(' · ') : t('dashboard.history_no_changes');

  const triggerKeyMap = {
    webhook: 'dashboard.history_trigger_webhook',
    poll: 'dashboard.history_trigger_poll',
    manual: 'dashboard.history_trigger_manual',
    scheduled: 'dashboard.history_trigger_scheduled',
    window_refresh: 'dashboard.history_trigger_window_refresh',
  } as const satisfies Record<SyncHistoryEntry['trigger'], string>;

  const directionLabel = entry.direction === 'forward'
    ? t('dashboard.history_direction_forward')
    : t('dashboard.history_direction_reverse');

  return (
    <div className="flex items-start gap-3 px-4 py-3 hover:bg-surface-hover transition-colors">
      <div className="mt-0.5 shrink-0">
        {entry.direction === 'forward'
          ? <ArrowRight className="h-4 w-4 text-muted" aria-hidden="true" />
          : <ArrowLeft className="h-4 w-4 text-muted" aria-hidden="true" />}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-start justify-between gap-2">
          <p className="text-sm text-primary truncate">{directionLabel}</p>
          <span className="shrink-0 text-xs tabular-nums text-muted" title={relativeTime}>
            {absoluteTime}
          </span>
        </div>
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-secondary">{statsLine}</span>
          <span className="text-xs text-muted" aria-hidden="true">·</span>
          <Badge variant={entry.outcome === 'success' ? 'success' : 'error'}>
            {entry.outcome === 'success' ? t('dashboard.history_success') : t('dashboard.history_failed')}
          </Badge>
          <span className="text-xs text-muted" aria-hidden="true">·</span>
          <span className="text-xs text-muted">{t(triggerKeyMap[entry.trigger])}</span>
        </div>
        {entry.outcome !== 'success' && entry.errorSummary != null && (
          <p className="mt-0.5 truncate text-xs text-error">
            {entry.errorSummary in SYNC_ERROR_KEY_MAP
              ? t((SYNC_ERROR_KEY_MAP[entry.errorSummary] ?? entry.errorSummary) as never)
              : entry.errorSummary}
          </p>
        )}
      </div>
    </div>
  );
}
