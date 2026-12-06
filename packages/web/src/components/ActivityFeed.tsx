import { Activity, ArrowRight, Check, ChevronDown, Loader2, X } from 'lucide-react';
import type React from 'react';
import { useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDistanceToNow } from 'date-fns';
import { enUS } from 'date-fns/locale';

import type { SyncHistoryEntry } from '@calcloak/shared/types';

import { DATE_FNS_LOCALES } from '../lib/date-locales.js';
import { SYNC_ERROR_KEY_MAP } from '../lib/syncErrors.js';
import { Skeleton } from './ui/skeleton.js';
import { cn } from '../lib/utils.js';

export interface ActivityFeedEntry {
  historyEntry: SyncHistoryEntry;
  srcName: string;
  destName: string;
}

interface ActivityFeedProps {
  entries: ActivityFeedEntry[];
  loading: boolean;
  loadingMore: boolean;
  onShowMore: () => void;
  hasMore: boolean;
  language: string;
  newEntryIds: Set<string>;
}

function ActivityFeedRow({
  entry,
  srcName,
  destName,
  isNew,
  language,
}: {
  entry: SyncHistoryEntry;
  srcName: string;
  destName: string;
  isNew: boolean;
  language: string;
}): React.ReactElement {
  const { t } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const dateFnsLocale = DATE_FNS_LOCALES[language] ?? enUS;

  const relativeTime = formatDistanceToNow(new Date(entry.completedAt), {
    addSuffix: true,
    locale: dateFnsLocale,
  });

  const handleAnimationEnd = useCallback(() => {
    if (rowRef.current !== null) {
      rowRef.current.classList.remove('feed-row-enter');
    }
  }, []);

  let resultText: string;
  if (entry.outcome === 'success') {
    const parts: string[] = [];
    if (entry.eventsCreated > 0) {
      parts.push(t('dashboard.events_created', { count: entry.eventsCreated }));
    }
    if (entry.eventsUpdated > 0) {
      parts.push(t('dashboard.events_updated', { count: entry.eventsUpdated }));
    }
    if (entry.eventsDeleted > 0) {
      parts.push(t('dashboard.events_deleted', { count: entry.eventsDeleted }));
    }
    resultText = parts.length > 0
      ? parts.join(' · ')
      : t('dashboard.events_synced_zero');
  }
  else {
    const summary = entry.errorSummary;
    if (summary == null) {
      resultText = t('dashboard.sync_failed');
    }
    else if (summary in SYNC_ERROR_KEY_MAP) {
      resultText = t((SYNC_ERROR_KEY_MAP[summary] ?? summary) as never);
    }
    else {
      resultText = summary;
    }
  }

  return (
    <div
      ref={rowRef}
      role="listitem"
      className={cn(
        'flex items-center gap-5 px-5 py-3.5 transition-colors hover:bg-surface-hover',
        isNew && 'feed-row-enter',
      )}
      onAnimationEnd={isNew ? handleAnimationEnd : undefined}
    >
      <div className="shrink-0">
        {entry.outcome === 'success'
          ? <Check className="h-3.5 w-3.5 text-success" aria-hidden="true" />
          : <X className="h-3.5 w-3.5 text-error" aria-hidden="true" />}
      </div>
      <div className="min-w-0 flex-1 flex items-end justify-between gap-2">
        <div className="min-w-0">
          <p className="text-sm font-medium text-primary truncate flex items-center gap-1">
            <span className="truncate">{srcName}</span>
            <ArrowRight className="h-3 w-3 text-accent shrink-0" aria-hidden="true" />
            <span className="truncate">{destName}</span>
          </p>
          <p className={cn(
            'mt-0.5 text-sm truncate',
            entry.outcome === 'success' ? 'text-secondary' : 'text-error',
          )}
          >
            {resultText}
          </p>
        </div>
        <span className="shrink-0 self-end text-xs text-secondary tabular-nums">
          {relativeTime}
        </span>
      </div>
    </div>
  );
}

export function ActivityFeed({
  entries,
  loading,
  loadingMore,
  onShowMore,
  hasMore,
  language,
  newEntryIds,
}: ActivityFeedProps): React.ReactElement {
  const { t } = useTranslation();

  if (loading) {
    return (
      <div className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle">
        {[0, 1, 2, 3].map(i => (
          <div key={i} className="flex items-center gap-5 px-5 py-3.5">
            <Skeleton className="h-3.5 w-3.5 rounded-full shrink-0" />
            <div className="flex-1 space-y-1.5">
              <Skeleton className="h-4 w-48" />
              <Skeleton className="h-3.5 w-32" />
            </div>
            <Skeleton className="h-3 w-12 shrink-0" />
          </div>
        ))}
      </div>
    );
  }

  if (entries.length === 0) {
    return (
      <div className="overflow-hidden rounded-xl border border-subtle bg-surface">
        <div className="flex flex-col items-center text-center py-10 px-6">
          <Activity className="h-8 w-8 text-muted mb-3" aria-hidden="true" />
          <p className="text-sm font-medium text-primary">
            {t('dashboard.no_activity_title')}
          </p>
          <p className="mt-1 text-sm text-secondary">
            {t('dashboard.no_activity_body')}
          </p>
        </div>
      </div>
    );
  }

  return (
    <div
      role="list"
      className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle"
    >
      {entries.map(({ historyEntry, srcName, destName }) => (
        <ActivityFeedRow
          key={historyEntry.id}
          entry={historyEntry}
          srcName={srcName}
          destName={destName}
          isNew={newEntryIds.has(historyEntry.id)}
          language={language}
        />
      ))}
      {hasMore && (
        <button
          type="button"
          className="w-full cursor-pointer py-3 text-center text-xs font-medium text-accent hover:text-accent-hover hover:bg-surface-hover transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:opacity-60 disabled:cursor-not-allowed"
          onClick={onShowMore}
          disabled={loadingMore}
        >
          {loadingMore
            ? <Loader2 className="inline-block h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            : (
                <span className="inline-flex items-center gap-1">
                  {t('dashboard.show_more')}
                  <ChevronDown className="h-3 w-3" aria-hidden="true" />
                </span>
              )}
        </button>
      )}
    </div>
  );
}
