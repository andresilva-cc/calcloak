import { ArrowRight, Check, ChevronLeft, Clock, Loader2 } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import type { AccountResponse, SyncMappingResponse } from '@calcloak/shared/types';

import { api } from '../api.js';
import { getMappingCreateErrorKey, getUserFriendlyError } from '../lib/error.js';
import { WizardLayout } from '../components/layouts/WizardLayout.js';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { GradientSeparator } from '../components/ui/gradient-separator.js';
import { Spinner } from '../components/ui/spinner.js';

type Account = AccountResponse;

interface PendingMappingData {
  sourceCalendarId: string;
  destinationCalendarId: string;
  sourceName: string;
  destinationName: string;
  sourceEmail: string;
  destinationEmail: string;
  sourceProvider?: string;
  destinationProvider?: string;
  name?: string;
}

interface MappingState extends PendingMappingData {
  status: 'pending' | 'success' | 'error';
  error?: string;
}

/** A created mapping being tracked in the syncing phase. */
interface TrackedMapping extends PendingMappingData {
  id: string;
  baselineLastSyncedAt: string | null;
  synced: boolean;
}

type Phase = 'form' | 'syncing' | 'celebrating';
type CelebrationVariant = 'success' | 'timeout';

const POLL_INTERVAL_MS = 2500;
const SYNC_CAP_MS = 50_000;

function ProviderIcon({ provider }: { provider?: string }): React.ReactElement {
  if (provider === 'google') {
    return (
      <span
        className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full border border-subtle bg-surface-active text-muted"
        aria-hidden="true"
      >
        <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
        </svg>
      </span>
    );
  }
  return (
    <span
      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md border border-subtle bg-surface-active text-muted"
      aria-hidden="true"
    >
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M1 1h10v10H1V1zm12 0h10v10H13V1zM1 13h10v10H1V13zm12 0h10v10H13V13z" />
      </svg>
    </span>
  );
}

export function SetupConfirmPage(): React.ReactElement {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [mappingStates, setMappingStates] = useState<MappingState[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [phase, setPhase] = useState<Phase>('form');
  const [celebrationVariant, setCelebrationVariant] = useState<CelebrationVariant>('success');
  const [trackedMappings, setTrackedMappings] = useState<TrackedMapping[]>([]);

  // Refs for polling (stable across renders)
  const syncStartedAtRef = useRef<number>(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const inflightRef = useRef(false);
  const mountedRef = useRef(true);
  // Current tracked state snapshot for use inside the polling closure
  const trackedRef = useRef<TrackedMapping[]>([]);
  // Accumulates created mapping IDs + data across all submit attempts (survives retries)
  const allCreatedRef = useRef<Array<{ data: PendingMappingData; id: string }>>([]);

  // Focus targets for a11y
  const syncingHeadingRef = useRef<HTMLHeadingElement>(null);
  const viewMappingsBtnRef = useRef<HTMLButtonElement>(null);

  const wizardSteps = [
    { label: t('setup.wizard_steps.accounts') },
    { label: t('setup.wizard_steps.calendars') },
    { label: t('setup.wizard_steps.mappings') },
    { label: t('setup.wizard_steps.confirm') },
  ];

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    const pendingRaw = localStorage.getItem('setup_pending_mappings');
    if (!pendingRaw) {
      void navigate('/setup/mappings');
      return;
    }

    let pendingMappings: PendingMappingData[];
    try {
      pendingMappings = JSON.parse(pendingRaw) as PendingMappingData[];
    }
    catch {
      toast.warning(t('setup.confirm.mapping_data_lost'));
      void navigate('/setup/mappings');
      return;
    }
    setMappingStates(pendingMappings.map(m => ({ ...m, status: 'pending' })));

    api.get<Account[]>('/accounts')
      .then((data) => {
        setAccounts(data);
      })
      .catch(() => {
        // Non-critical — still show confirm page
      })
      .finally(() => {
        setLoading(false);
      });
  }, [navigate, t]);

  // Focus syncing heading when phase becomes 'syncing'
  useEffect(() => {
    if (phase === 'syncing') {
      syncingHeadingRef.current?.focus();
    }
  }, [phase]);

  // Focus "View my mappings" button when phase becomes 'celebrating'
  useEffect(() => {
    if (phase === 'celebrating') {
      viewMappingsBtnRef.current?.focus();
    }
  }, [phase]);

  // Clear polling interval on unmount
  useEffect(() => {
    return () => {
      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    };
  }, []);

  function startPolling(initialTracked: TrackedMapping[]): void {
    trackedRef.current = initialTracked;
    syncStartedAtRef.current = Date.now();
    inflightRef.current = false;

    const tick = (): void => {
      if (inflightRef.current) return;

      const elapsed = Date.now() - syncStartedAtRef.current;
      if (elapsed >= SYNC_CAP_MS) {
        if (intervalRef.current !== null) {
          clearInterval(intervalRef.current);
          intervalRef.current = null;
        }
        if (mountedRef.current) {
          setCelebrationVariant('timeout');
          setPhase('celebrating');
        }
        return;
      }

      inflightRef.current = true;
      api.get<SyncMappingResponse[]>('/sync-mappings')
        .then((mappings) => {
          if (!mountedRef.current) return;

          const current = trackedRef.current;
          const updatedTracked = current.map((tm) => {
            if (tm.synced) return tm;
            const fresh = mappings.find(m => m.id === tm.id);
            if (fresh === undefined) return tm;
            // Baseline-change approach: synced once lastSyncedAt differs from baseline
            const changed = fresh.lastSyncedAt !== tm.baselineLastSyncedAt;
            return { ...tm, synced: changed };
          });

          trackedRef.current = updatedTracked;
          setTrackedMappings(updatedTracked);

          const syncedCount = updatedTracked.filter(m => m.synced).length;

          if (syncedCount === updatedTracked.length) {
            if (intervalRef.current !== null) {
              clearInterval(intervalRef.current);
              intervalRef.current = null;
            }
            if (mountedRef.current) {
              setCelebrationVariant('success');
              setPhase('celebrating');
            }
          }
        })
        .catch(() => {
          // Skip tick on error; cap will handle eventual timeout
        })
        .finally(() => {
          inflightRef.current = false;
        });
    };

    // Run first tick immediately, then on interval
    tick();
    intervalRef.current = setInterval(tick, POLL_INTERVAL_MS);
  }

  async function completeSetup(): Promise<void> {
    try {
      await api.post('/sync/trigger');
    }
    catch {
      // Non-critical
    }
    localStorage.removeItem('setup_sources');
    localStorage.removeItem('setup_destination');
    localStorage.removeItem('setup_pending_mappings');
    void navigate('/mappings');
  }

  async function handleStartSync(): Promise<void> {
    setSubmitting(true);

    // Reset pending/error mappings to 'pending' before re-attempting; keep 'success' as-is
    const results: MappingState[] = mappingStates.map(m =>
      m.status !== 'success' ? { ...m, status: 'pending', error: undefined } : m,
    );
    setMappingStates(results);

    interface CreateResponse {
      id: string;
    }

    for (let i = 0; i < results.length; i++) {
      const mapping = results[i];
      if (mapping === undefined || mapping.status === 'success') {
        continue;
      }
      try {
        const resp = await api.post<CreateResponse>('/sync-mappings', {
          sourceCalendarId: mapping.sourceCalendarId,
          destinationCalendarId: mapping.destinationCalendarId,
          ...(mapping.name !== undefined && mapping.name.trim().length > 0 ? { name: mapping.name.trim() } : {}),
        });
        results[i] = { ...mapping, status: 'success' };
        allCreatedRef.current.push({ data: mapping, id: resp.id });
      }
      catch (err) {
        const errorKey = getMappingCreateErrorKey(err);
        // errorKey is a valid i18n key but TS can't narrow string → literal; cast is safe here
        const msg = errorKey !== null ? t(errorKey as never) : getUserFriendlyError(err, t('setup.confirm.create_failed'));
        results[i] = { ...mapping, status: 'error', error: msg };
      }
    }

    setMappingStates(results);
    setSubmitting(false);

    const successCount = results.filter(r => r.status === 'success').length;
    const errorCount = results.filter(r => r.status === 'error').length;

    if (errorCount === 0) {
      // Full success: GET /sync-mappings once to capture real baselines for all created mappings
      let baselineMap: Map<string, string | null> = new Map();
      try {
        const currentMappings = await api.get<SyncMappingResponse[]>('/sync-mappings');
        for (const m of currentMappings) {
          baselineMap.set(m.id, m.lastSyncedAt ?? null);
        }
      }
      catch {
        // If baseline fetch fails, fall back to null — polling will still work
        baselineMap = new Map();
      }

      const tracked: TrackedMapping[] = allCreatedRef.current.map(({ data, id }) => ({
        ...data,
        id,
        baselineLastSyncedAt: baselineMap.get(id) ?? null,
        synced: false,
      }));
      setTrackedMappings(tracked);
      setPhase('syncing');
      startPolling(tracked);
    }
    else if (successCount === 0) {
      toast.error(t('setup.confirm.create_failed'));
    }
    else {
      toast.warning(t('setup.confirm.partial_success', { created: successCount, failed: errorCount }));
    }
  }

  async function handleContinueWithSuccessful(): Promise<void> {
    setSubmitting(true);
    try {
      await completeSetup();
    }
    finally {
      setSubmitting(false);
    }
  }

  const successCount = mappingStates.filter(m => m.status === 'success').length;
  const errorCount = mappingStates.filter(m => m.status === 'error').length;
  const isPartialFailure = successCount > 0 && errorCount > 0;
  const isAllFailed = successCount === 0 && errorCount > 0;

  // Derived values for syncing/celebrating phases
  const syncedCount = trackedMappings.filter(m => m.synced).length;
  const totalCount = trackedMappings.length;

  // Distinct calendar count across all tracked mappings (source + dest)
  const distinctCalendars = new Set<string>();
  for (const m of trackedMappings) {
    distinctCalendars.add(m.sourceCalendarId);
    distinctCalendars.add(m.destinationCalendarId);
  }
  const calendarCount = distinctCalendars.size;

  // -----------------------------------------------------------------------
  // Syncing phase UI
  // -----------------------------------------------------------------------
  if (phase === 'syncing') {
    return (
      <WizardLayout steps={wizardSteps} currentStep={4}>
        <div
          className="rounded-xl border border-subtle bg-surface p-6 space-y-6"
          role="status"
          aria-busy="true"
          aria-label={t('setup.first_sync.syncing_title')}
        >
          {/* Header */}
          <div className="flex flex-col items-center text-center gap-3">
            <Spinner size="lg" />
            <h2
              ref={syncingHeadingRef}
              tabIndex={-1}
              className="font-heading text-base font-semibold text-primary"
            >
              {t('setup.first_sync.syncing_title')}
            </h2>
            <p className="text-sm text-secondary">
              {t('setup.first_sync.syncing_subtitle')}
            </p>
          </div>

          {/* Progress indicator */}
          <div aria-live="polite" aria-atomic="true">
            {totalCount > 1
              ? (
                  <div className="space-y-2">
                    <div className="h-1.5 w-full rounded-full bg-surface-hover overflow-hidden">
                      <div
                        className="h-full rounded-full transition-[width] duration-[300ms] ease-out"
                        style={{
                          width: `${totalCount > 0 ? (syncedCount / totalCount) * 100 : 0}%`,
                          background: 'var(--gradient-line)',
                        }}
                      />
                    </div>
                    <p className="text-xs text-secondary text-center">
                      {t('setup.first_sync.progress_count', { synced: syncedCount, total: totalCount })}
                    </p>
                  </div>
                )
              : (
                  <p className="text-sm text-secondary text-center">
                    {t('setup.first_sync.syncing_single')}
                  </p>
                )}
          </div>

          {/* Per-mapping list */}
          {trackedMappings.length > 0 && (
            <div className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle">
              {trackedMappings.map((mapping, index) => (
                <div
                  key={`${mapping.sourceCalendarId}-${mapping.destinationCalendarId}-${index}`}
                  className="flex items-center gap-3 px-5 py-4"
                >
                  <div className="min-w-0 flex-1">
                    <p className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-primary truncate">
                      <span className="truncate">{mapping.sourceName}</span>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                      <span className="truncate">{mapping.destinationName}</span>
                    </p>
                    <p className="mt-1 flex items-center gap-1.5 text-sm text-secondary truncate">
                      <span className="truncate">{mapping.sourceEmail}</span>
                      <ArrowRight className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                      <span className="truncate">{mapping.destinationEmail}</span>
                    </p>
                  </div>
                  {mapping.synced
                    ? (
                        <Badge variant="success" className="shrink-0">
                          <Check className="h-3 w-3" aria-hidden="true" />
                          {t('setup.first_sync.badge_synced')}
                        </Badge>
                      )
                    : (
                        <Badge variant="neutral" className="shrink-0">
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                          {t('setup.first_sync.badge_syncing')}
                        </Badge>
                      )}
                </div>
              ))}
            </div>
          )}
        </div>
      </WizardLayout>
    );
  }

  // -----------------------------------------------------------------------
  // Celebrating phase UI
  // -----------------------------------------------------------------------
  if (phase === 'celebrating') {
    const isSuccess = celebrationVariant === 'success';
    return (
      <WizardLayout steps={wizardSteps} currentStep={4}>
        <div
          role="status"
          aria-live="polite"
          className="flex flex-col items-center text-center max-w-md mx-auto py-8 space-y-6"
        >
          {/* Icon circle */}
          {isSuccess
            ? (
                <div className="animate-first-sync-pop flex h-16 w-16 items-center justify-center rounded-full bg-success-subtle">
                  <Check
                    className="animate-first-sync-check h-8 w-8 text-success"
                    aria-hidden="true"
                  />
                </div>
              )
            : (
                <div className="flex h-16 w-16 items-center justify-center rounded-full bg-info-subtle">
                  <Clock className="h-8 w-8 text-info" aria-hidden="true" />
                </div>
              )}

          {/* Headline */}
          <h2 className="font-heading text-2xl font-semibold text-primary">
            {isSuccess ? t('setup.first_sync.success_title') : t('setup.first_sync.timeout_title')}
          </h2>

          {/* Count affirmation or timeout body */}
          {isSuccess
            ? (
                <div className="space-y-2 text-center">
                  <p className="text-base text-secondary" data-testid="success-summary">
                    {t('setup.first_sync.success_summary', { count: totalCount, mappingCount: totalCount, calendarCount })}
                  </p>
                  <p className="text-sm text-secondary">
                    {t('setup.first_sync.success_reassurance')}
                  </p>
                </div>
              )
            : (
                <p className="text-sm text-secondary" data-testid="timeout-body">
                  {t('setup.first_sync.timeout_body')}
                </p>
              )}

          {/* CTA */}
          <Button
            ref={viewMappingsBtnRef}
            variant="primary"
            data-testid="view-mappings-cta"
            onClick={() => { void completeSetup(); }}
          >
            {t('setup.first_sync.view_mappings_cta')}
          </Button>
        </div>
      </WizardLayout>
    );
  }

  // -----------------------------------------------------------------------
  // Form phase UI (original confirm form)
  // -----------------------------------------------------------------------
  return (
    <WizardLayout steps={wizardSteps} currentStep={4}>
      <div className="space-y-6">
        <div>
          <h1 className="font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
            {t('setup.confirm.title')}
          </h1>
        </div>

        {/* Summary card — always rendered; skeleton inside when loading */}
        <div
          className="rounded-xl border border-subtle bg-surface p-6 space-y-6"
          aria-busy={loading || undefined}
          aria-label={loading ? t('setup.confirm.title') : undefined}
        >
          {loading
            ? (
                <div className="animate-pulse space-y-3">
                  <div className="h-4 w-36 rounded bg-surface-hover" />
                  <div className="h-16 rounded-lg bg-surface-hover" />
                </div>
              )
            : (
                <>
                  {/* Connected accounts section */}
                  {accounts.length > 0 && (
                    <div>
                      <p className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-xs font-semibold uppercase tracking-overline">
                        {t('setup.confirm.connected_accounts_heading')}
                      </p>
                      <ul className="mt-3 space-y-2">
                        {accounts.map(account => (
                          <li key={account.id} className="flex items-center gap-2">
                            <ProviderIcon provider={account.provider} />
                            <span className="text-sm text-primary">{account.email}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {accounts.length > 0 && mappingStates.length > 0 && (
                    <GradientSeparator className="max-w-[560px] mx-auto" />
                  )}

                  {/* Sync mappings section */}
                  {mappingStates.length > 0 && (
                    <div>
                      <p className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-xs font-semibold uppercase tracking-overline">
                        {t('setup.confirm.sync_mappings_heading')}
                      </p>
                      <div className="mt-3 overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle">
                        {mappingStates.map((mapping, index) => (
                          <div
                            key={`${mapping.sourceCalendarId}-${mapping.destinationCalendarId}-${index}`}
                            className="flex items-center gap-3 px-5 py-4"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="flex min-w-0 flex-1 items-center gap-1.5 font-medium text-primary truncate">
                                <span className="truncate">{mapping.sourceName}</span>
                                <ArrowRight className="h-3.5 w-3.5 shrink-0 text-accent" aria-hidden="true" />
                                <span className="truncate">{mapping.destinationName}</span>
                              </p>
                              <p className="mt-1 flex items-center gap-1.5 text-sm text-secondary truncate">
                                <span className="truncate">{mapping.sourceEmail}</span>
                                <ArrowRight className="h-3 w-3 shrink-0 text-accent" aria-hidden="true" />
                                <span className="truncate">{mapping.destinationEmail}</span>
                              </p>
                            </div>
                            {mapping.status === 'success' && (
                              <Badge variant="success" className="shrink-0">{t('setup.confirm.mapping_created')}</Badge>
                            )}
                            {mapping.status === 'error' && (
                              <Badge variant="error" className="shrink-0">{t('setup.confirm.mapping_failed')}</Badge>
                            )}
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              )}
        </div>

        {/* Privacy alert */}
        <Alert variant="info">
          <AlertTitle>{t('setup.confirm.privacy_title')}</AlertTitle>
          <AlertDescription className="mt-1">
            {t('setup.confirm.privacy_body')}
          </AlertDescription>
        </Alert>

        {/* Failed mappings error */}
        {mappingStates.some(m => m.status === 'error') && (
          <Alert variant="error">
            <AlertTitle>{t('setup.confirm.failed_title')}</AlertTitle>
            <AlertDescription>
              <ul className="mt-1 space-y-1">
                {mappingStates
                  .filter(m => m.status === 'error')
                  .map((m, i) => (
                    <li key={i} className="text-xs">
                      {m.sourceName}
                      {' → '}
                      {m.destinationName}
                      {': '}
                      {m.error}
                    </li>
                  ))}
              </ul>
            </AlertDescription>
          </Alert>
        )}

        {/* Navigation row — always visible */}
        <div className="flex items-center justify-between pt-2">
          <Button
            variant="default"
            onClick={() => { void navigate('/setup/mappings'); }}
            disabled={submitting}
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
            {t('common.back')}
          </Button>
          <div className="flex items-center gap-3">
            {isPartialFailure && (
              <Button
                variant="link"
                onClick={() => { void handleContinueWithSuccessful(); }}
                disabled={submitting}
              >
                {t('setup.confirm.continue_with_successful')}
              </Button>
            )}
            <Button
              variant="primary"
              data-testid="confirm-primary-cta"
              aria-busy={submitting || undefined}
              onClick={() => { void handleStartSync(); }}
              disabled={submitting || mappingStates.length === 0 || loading}
            >
              {submitting
                ? (
                    <>
                      <Spinner />
                      {t('setup.confirm.submitting')}
                    </>
                  )
                : isPartialFailure
                  ? t('setup.confirm.retry_failed', { count: errorCount })
                  : isAllFailed
                    ? t('common.retry')
                    : t('setup.confirm.submit')}
            </Button>
          </div>
        </div>
      </div>
    </WizardLayout>
  );
}
