import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { Check } from 'lucide-react';
import { formatDistanceToNow } from 'date-fns';
import { enUS } from 'date-fns/locale';

import type {
  AccountResponse,
  ActivityResponse,
  SyncMappingResponse,
  SyncStatusResponse,
} from '@calcloak/shared/types';

import { useAuth } from '../AuthContext.js';
import { api } from '../api.js';
import { DATE_FNS_LOCALES } from '../lib/date-locales.js';
import { getUserFriendlyError } from '../lib/error.js';
import { ActivityFeed } from '../components/ActivityFeed.js';
import type { ActivityFeedEntry } from '../components/ActivityFeed.js';
import { SyncPulse } from '../components/SyncPulse.js';
import { AuthenticatedLayout } from '../components/layouts/AuthenticatedLayout.js';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert.js';
import { Skeleton } from '../components/ui/skeleton.js';

const ACTIVITY_PAGE_SIZE = 6;

interface HealthResult {
  state: 'healthy' | 'warning' | 'error' | 'empty' | 'first_sync_pending';
  description?: string;
}

function buildFeedEntries(
  activityEntries: ActivityResponse['activity'],
): ActivityFeedEntry[] {
  return activityEntries.map(e => ({
    historyEntry: e,
    srcName: e.sourceName,
    destName: e.destName,
  }));
}

export function DashboardPage(): React.ReactElement {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { isPending } = useAuth();

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [accounts, setAccounts] = useState<AccountResponse[]>([]);
  const [mappings, setMappings] = useState<SyncMappingResponse[]>([]);
  const [syncStatus, setSyncStatus] = useState<SyncStatusResponse>({
    lastRunAt: null,
    totalEventLinksCount: 0,
    accountsNeedingReauth: [],
  });
  const [feedEntries, setFeedEntries] = useState<ActivityFeedEntry[]>([]);
  const [prevEntryIds, setPrevEntryIds] = useState<Set<string>>(new Set());
  const [newEntryIds, setNewEntryIds] = useState<Set<string>>(new Set());
  const [hasMore, setHasMore] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [visibleCount, setVisibleCount] = useState(ACTIVITY_PAGE_SIZE);
  const loadedActivityCountRef = useRef(0);

  const [syncing, setSyncing] = useState(false);
  const [syncCooldown, setSyncCooldown] = useState(false);
  const [syncCooldownSecs, setSyncCooldownSecs] = useState(0);
  const [dotAcknowledge, setDotAcknowledge] = useState(false);
  const syncIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const dotAckTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reloadTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  function loadData(): void {
    setLoading(true);
    setLoadError(null);
    setHasMore(true);
    setVisibleCount(ACTIVITY_PAGE_SIZE);
    loadedActivityCountRef.current = 0;

    Promise.all([
      api.get<AccountResponse[]>('/accounts'),
      api.get<SyncMappingResponse[]>('/sync-mappings'),
      api.get<SyncStatusResponse>('/sync/status'),
      api.get<ActivityResponse>(`/sync/activity?offset=0&limit=${ACTIVITY_PAGE_SIZE}`),
    ])
      .then(([accts, maps, status, activityRes]) => {
        setAccounts(accts);
        setMappings(maps);
        setSyncStatus(status);

        if (maps.length === 0) {
          setFeedEntries([]);
          setHasMore(false);
          return;
        }

        loadedActivityCountRef.current = activityRes.activity.length;
        if (activityRes.activity.length < ACTIVITY_PAGE_SIZE || activityRes.activity.length >= activityRes.total) {
          setHasMore(false);
        }

        const entries = buildFeedEntries(activityRes.activity);
        setFeedEntries((prev) => {
          const existingIds = new Set(prev.map(e => e.historyEntry.id));
          const incoming = new Set(entries.map(e => e.historyEntry.id));
          const freshIds = new Set<string>();
          for (const id of incoming) {
            if (!existingIds.has(id)) {
              freshIds.add(id);
            }
          }
          setNewEntryIds(freshIds);
          setPrevEntryIds(incoming);
          return entries;
        });
      })
      .catch((err: unknown) => {
        setLoadError(getUserFriendlyError(err, t('dashboard.load_error_title')));
      })
      .finally(() => {
        setLoading(false);
      });
  }

  useEffect(() => {
    if (!isPending) {
      loadData();
    }
    else {
      setLoading(false);
    }
    return () => {
      if (syncIntervalRef.current !== null) {
        clearInterval(syncIntervalRef.current);
      }
      if (dotAckTimeoutRef.current !== null) {
        clearTimeout(dotAckTimeoutRef.current);
      }
      if (reloadTimeoutRef.current !== null) {
        clearTimeout(reloadTimeoutRef.current);
      }
    };
  }, [isPending]);

  // Seed prevEntryIds on first load
  useEffect(() => {
    if (!loading && feedEntries.length > 0 && prevEntryIds.size === 0) {
      setPrevEntryIds(new Set(feedEntries.map(e => e.historyEntry.id)));
    }
  }, [loading, feedEntries, prevEntryIds.size]);

  async function handleSyncNow(): Promise<void> {
    if (syncCooldown) {
      return;
    }
    setSyncing(true);
    try {
      await api.post('/sync/trigger');
      toast.success(t('sync.started'));

      // Animate the dot
      setDotAcknowledge(true);
      dotAckTimeoutRef.current = setTimeout(() => {
        setDotAcknowledge(false);
      }, 400);

      // Start cooldown
      setSyncCooldown(true);
      setSyncCooldownSecs(60);
      syncIntervalRef.current = setInterval(() => {
        setSyncCooldownSecs((prev) => {
          if (prev <= 1) {
            if (syncIntervalRef.current !== null) {
              clearInterval(syncIntervalRef.current);
            }
            setSyncCooldown(false);
            return 0;
          }
          return prev - 1;
        });
      }, 1000);

      // Refetch after 5 seconds to show the new run
      reloadTimeoutRef.current = setTimeout(() => {
        loadData();
      }, 5000);
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('common.error_generic')));
    }
    finally {
      setSyncing(false);
    }
  }

  async function handleShowMore(): Promise<void> {
    if (loadingMore) {
      return;
    }

    const nextVisible = visibleCount + ACTIVITY_PAGE_SIZE;

    // If we have enough entries buffered, just reveal more
    if (nextVisible <= feedEntries.length) {
      setVisibleCount(nextVisible);
      return;
    }

    // Need to fetch more from API
    if (!hasMore) {
      // No more API data — just show everything we have
      setVisibleCount(feedEntries.length);
      return;
    }

    setLoadingMore(true);
    const offset = loadedActivityCountRef.current;
    try {
      const activityRes = await api.get<ActivityResponse>(
        `/sync/activity?offset=${offset}&limit=${ACTIVITY_PAGE_SIZE}`,
      );

      if (activityRes.activity.length < ACTIVITY_PAGE_SIZE
        || loadedActivityCountRef.current + activityRes.activity.length >= activityRes.total) {
        setHasMore(false);
      }

      loadedActivityCountRef.current = offset + activityRes.activity.length;
      const newEntries = buildFeedEntries(activityRes.activity);
      setFeedEntries(prev => [...prev, ...newEntries]);
      setVisibleCount(Math.min(nextVisible, feedEntries.length + newEntries.length));
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('common.error_generic')));
    }
    finally {
      setLoadingMore(false);
    }
  }

  function deriveHealth(): HealthResult {
    if (mappings.length === 0) {
      return { state: 'empty' };
    }

    // Only flag reauth for accounts that have at least one active (non-paused) mapping.
    // Paused mappings are intentional — their broken account should not surface as a warning.
    const activeMappings = mappings.filter(m => m.pausedAt === null);
    const activeAccountEmails = new Set([
      ...activeMappings.map(m => m.sourceCalendar.accountEmail),
      ...activeMappings.map(m => m.destinationCalendar.accountEmail),
    ]);
    const actionableReauthIds = syncStatus.accountsNeedingReauth.filter(
      id => accounts.some(a => a.id === id && activeAccountEmails.has(a.email)),
    );

    if (actionableReauthIds.length > 0) {
      const firstId = actionableReauthIds[0];
      const email
        = accounts.find(a => actionableReauthIds.includes(a.id))?.email
          ?? firstId
          ?? '';
      return {
        state: 'warning',
        description: t('dashboard.issue_reauth', { email }),
      };
    }

    const recentEntries = feedEntries.slice(0, 5);
    const recentFailures = recentEntries.filter(e => e.historyEntry.outcome === 'failed');

    if (recentFailures.length >= 3) {
      return {
        state: 'error',
        description: t('dashboard.issue_failures', { count: recentFailures.length }),
      };
    }

    if (recentFailures.length >= 1) {
      return {
        state: 'warning',
        description: t('dashboard.issue_some_failures', { count: recentFailures.length }),
      };
    }

    if (activeMappings.length > 0 && activeMappings.every(m => m.lastSyncedAt === null)) {
      return { state: 'first_sync_pending' };
    }

    return { state: 'healthy' };
  }

  const health = deriveHealth();

  const footerText = t('dashboard.footer_sync');

  if (isPending) {
    return (
      <AuthenticatedLayout>
        <div className="rounded-xl border border-subtle bg-surface p-8">
          <p className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-xs font-semibold uppercase tracking-[0.08em] font-heading">
            {t('dashboard.pending.overline')}
          </p>
          <h1 className="mt-2 font-heading text-2xl font-bold leading-tight tracking-tight text-primary">
            {t('dashboard.pending.title')}
          </h1>
          <p className="mt-2 text-sm text-secondary">
            {t('dashboard.pending.subtitle')}
          </p>

          <div className="my-6 h-px bg-[image:var(--gradient-text)]" />

          <p className="text-xs font-semibold uppercase tracking-[0.08em] text-muted font-heading">
            {t('dashboard.pending.unlock_overline')}
          </p>
          <ul className="mt-3 space-y-2">
            <li className="flex items-center gap-2 text-sm text-secondary">
              <Check className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
              {t('dashboard.pending.unlock_calendars')}
            </li>
            <li className="flex items-center gap-2 text-sm text-secondary">
              <Check className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
              {t('dashboard.pending.unlock_mappings')}
            </li>
            <li className="flex items-center gap-2 text-sm text-secondary">
              <Check className="h-4 w-4 shrink-0 text-muted" aria-hidden="true" />
              {t('dashboard.pending.unlock_privacy')}
            </li>
          </ul>
        </div>
      </AuthenticatedLayout>
    );
  }

  return (
    <AuthenticatedLayout>
      {loading
        ? (
            <div aria-busy="true" aria-label={t('dashboard.title')}>
              {/* SyncPulse skeleton */}
              <div className="rounded-xl border border-subtle bg-surface px-6 py-8 sm:px-8 sm:py-10 text-center">
                <div className="flex items-center justify-center gap-2">
                  <Skeleton className="h-2.5 w-2.5 rounded-full" />
                  <Skeleton className="h-3 w-40" />
                </div>
                <Skeleton className="mx-auto mt-3 h-4 w-56" />
                <div className="mt-6 flex flex-col sm:flex-row items-center justify-center gap-3">
                  <Skeleton className="h-10 w-28 rounded-lg" />
                  <Skeleton className="h-10 w-36 rounded-lg" />
                </div>
              </div>

              {/* Activity feed skeleton */}
              <div className="mt-8">
                <Skeleton className="h-3 w-32 mb-3" />
                <div className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle">
                  {[0, 1, 2, 3].map(i => (
                    <div key={i} className="flex items-center gap-5 px-5 py-4">
                      <Skeleton className="h-3.5 w-3.5 rounded-full shrink-0" />
                      <div className="flex-1 space-y-1.5">
                        <Skeleton className="h-4 w-48" />
                        <Skeleton className="h-3.5 w-32" />
                      </div>
                      <Skeleton className="h-3 w-12 shrink-0" />
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )
        : loadError !== null
          ? (
              <Alert variant="error">
                <AlertTitle>{t('dashboard.load_error_title')}</AlertTitle>
                <AlertDescription>
                  {loadError}
                  {' '}
                  <button
                    type="button"
                    className="cursor-pointer underline underline-offset-2"
                    onClick={loadData}
                  >
                    {t('common.retry')}
                  </button>
                </AlertDescription>
              </Alert>
            )
          : (
              <>
                <SyncPulse
                  state={health.state}
                  issueDescription={health.description}
                  accountCount={accounts.length}
                  mappingCount={mappings.length}
                  eventCount={syncStatus.totalEventLinksCount}
                  lastSyncedAt={syncStatus.lastRunAt != null
                    ? formatDistanceToNow(new Date(syncStatus.lastRunAt), {
                        addSuffix: true,
                        locale: DATE_FNS_LOCALES[i18n.language] ?? enUS,
                      })
                    : null}
                  syncing={syncing}
                  syncCooldown={syncCooldown}
                  syncCooldownSecs={syncCooldownSecs}
                  dotAcknowledge={dotAcknowledge}
                  onSyncNow={() => { void handleSyncNow(); }}
                  onAddMapping={() => { void navigate('/mappings?new'); }}
                />

                {health.state !== 'empty' && (
                  <>
                    <div className="mt-8 mb-3 flex items-baseline justify-between">
                      <p className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-xs font-semibold uppercase tracking-[0.08em] font-heading">
                        {t('dashboard.recent_activity')}
                      </p>
                    </div>

                    <ActivityFeed
                      entries={feedEntries.slice(0, visibleCount)}
                      loading={false}
                      loadingMore={loadingMore}
                      onShowMore={() => { void handleShowMore(); }}
                      hasMore={hasMore || visibleCount < feedEntries.length}
                      language={i18n.language}
                      newEntryIds={newEntryIds}
                    />

                    <p className="mt-6 text-center text-xs text-muted">
                      {footerText}
                    </p>
                  </>
                )}
              </>
            )}
    </AuthenticatedLayout>
  );
}
