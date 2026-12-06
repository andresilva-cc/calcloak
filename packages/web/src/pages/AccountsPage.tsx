import { ChevronDown, Link2, Plus, RefreshCw, Unplug } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import type { AccountResponse, SyncMappingResponse } from '@calcloak/shared/types';

import { useAuth } from '../AuthContext.js';
import { api } from '../api.js';
import { useFinishOAuthConnection } from '../hooks/useFinishOAuthConnection.js';
import { getUserFriendlyError } from '../lib/error.js';
import { AuthenticatedLayout } from '../components/layouts/AuthenticatedLayout.js';
import { Alert, AlertDescription, AlertTitle } from '../components/ui/alert.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../components/ui/dialog.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { EmptyState } from '../components/ui/empty-state.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { Spinner } from '../components/ui/spinner.js';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '../components/ui/tooltip.js';

type Account = AccountResponse;

type AccountMapping = Pick<SyncMappingResponse, 'id' | 'sourceCalendar' | 'destinationCalendar'>;

function ProviderIcon({ provider }: { provider: string }): React.ReactElement {
  if (provider === 'google') {
    return (
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-subtle bg-surface-active text-muted" aria-hidden="true">
        <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
          <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
        </svg>
      </span>
    );
  }
  return (
    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-subtle bg-surface-active text-muted" aria-hidden="true">
      <svg className="h-4 w-4" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M1 1h10v10H1V1zm12 0h10v10H13V1zM1 13h10v10H1V13zm12 0h10v10H13V13z" />
      </svg>
    </span>
  );
}

function AccountRowSkeleton(): React.ReactElement {
  return (
    <div className="px-5 py-4 space-y-2" aria-hidden="true">
      <div className="flex items-center gap-3">
        <Skeleton className="h-8 w-8 shrink-0 rounded-full" />
        <Skeleton className="h-5 w-56" />
      </div>
      <div className="flex items-center gap-2 ml-11">
        <Skeleton className="h-4 w-16" />
        <Skeleton className="h-5 w-20 rounded-full" />
        <Skeleton className="h-4 w-24" />
      </div>
    </div>
  );
}

interface ConnectAccountDropdownProps {
  align: 'end' | 'center';
  connecting: 'google' | 'microsoft' | null;
  onConnect: (provider: 'google' | 'microsoft') => void;
  buttonClassName?: string;
  disabled?: boolean;
  ariaDescribedBy?: string;
}

function ConnectAccountDropdown({ align, connecting, onConnect, buttonClassName, disabled, ariaDescribedBy }: ConnectAccountDropdownProps): React.ReactElement {
  const { t } = useTranslation();

  // When pending/disabled, render a plain inert button — the Radix DropdownMenuTrigger
  // still opens even on a disabled <Button asChild>, so we bypass the dropdown entirely.
  if (disabled ?? false) {
    return (
      <Button variant="primary" className={buttonClassName} disabled aria-describedby={ariaDescribedBy}>
        <Plus className="h-4 w-4" aria-hidden="true" />
        {t('accounts.connect_account')}
        <ChevronDown className="h-4 w-4 opacity-70" aria-hidden="true" />
      </Button>
    );
  }

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="primary" className={buttonClassName} disabled={connecting !== null}>
          {connecting !== null
            ? (
                <>
                  <Spinner />
                  {t('accounts.connecting')}
                </>
              )
            : (
                <>
                  <Plus className="h-4 w-4" aria-hidden="true" />
                  {t('accounts.connect_account')}
                  <ChevronDown className="h-4 w-4 opacity-70" aria-hidden="true" />
                </>
              )}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align={align} className="w-52">
        <DropdownMenuItem onClick={() => { onConnect('google'); }}>
          <span className="flex h-5 w-5 items-center justify-center rounded-full border border-subtle bg-surface-active text-muted" aria-hidden="true">
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
            </svg>
          </span>
          {t('accounts.google_label')}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => { onConnect('microsoft'); }}>
          <span className="flex h-5 w-5 items-center justify-center rounded-md border border-subtle bg-surface-active text-muted" aria-hidden="true">
            <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
              <path d="M1 1h10v10H1V1zm12 0h10v10H13V1zM1 13h10v10H1V13zm12 0h10v10H13V13z" />
            </svg>
          </span>
          {t('accounts.microsoft_label')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function statusBadgeVariant(status: string): 'success' | 'error' | 'info' {
  if (status === 'active' || status === 'connected') {
    return 'success';
  }
  if (status === 'needs_reauth' || status === 'error') {
    return 'error';
  }
  return 'info';
}

export function AccountsPage(): React.ReactElement {
  const { t: tTyped } = useTranslation();
  // Cast to loose type to allow new i18n keys not yet in the locale file
  const t = tTyped as unknown as (key: string, options?: Record<string, unknown>) => string;
  const { isPending } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const connected = searchParams.get('connected');
  const oauthError = searchParams.get('error');
  useFinishOAuthConnection();

  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<'google' | 'microsoft' | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<Account | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);
  const [disconnectMappings, setDisconnectMappings] = useState<AccountMapping[]>([]);
  const [disconnectMappingsLoaded, setDisconnectMappingsLoaded] = useState(false);
  const [disconnectCleanupState, setDisconnectCleanupState] = useState<'idle' | 'in-progress'>('idle');
  const oauthHandledRef = useRef(false);

  useEffect(() => {
    if (oauthHandledRef.current) return;
    if (oauthError === null && connected === null) return;
    oauthHandledRef.current = true;
    if (oauthError !== null) {
      // W2 — clear the reconnect flag on ANY oauth error, not just success. Otherwise
      // it persists across the failed attempt and mislabels the user's NEXT connect
      // (even a brand-new "Connect account") as a reconnect.
      sessionStorage.removeItem('calcloak_reconnect');
      if (oauthError === 'oauth_cancelled') {
        toast.warning(t('accounts.oauth_cancelled'));
      }
      else if (oauthError === 'identity_unavailable') {
        toast.warning(t('accounts.oauth_identity_unavailable'));
      }
      else if (oauthError === 'oauth_session_mismatch') {
        toast.error(t('accounts.oauth_session_mismatch'));
      }
      else if (oauthError === 'reconnect_account_mismatch') {
        toast.error(t('accounts.oauth_reconnect_mismatch'));
      }
      else {
        toast.error(t('accounts.oauth_error'));
      }
    }
    if (connected !== null) {
      const wasReconnect = sessionStorage.getItem('calcloak_reconnect') === '1';
      sessionStorage.removeItem('calcloak_reconnect');
      if (wasReconnect) {
        toast.success(t('accounts.reconnect_success'));
      }
      else {
        const provider = connected === 'google' ? t('accounts.google_label') : t('accounts.microsoft_label');
        toast.success(t('accounts.provider_connected', { provider }));
      }
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('connected');
    url.searchParams.delete('error');
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  }, [connected, oauthError, t]);

  function loadAccounts(): void {
    // Skip fetch for pending users — /accounts is requireActive-gated (would 403)
    if (isPending) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    api.get<Account[]>('/accounts')
      .then((data) => {
        setAccounts(data);
      })
      .catch((err) => {
        setLoadError(getUserFriendlyError(err, t('accounts.load_error_title')));
      })
      .finally(() => {
        setLoading(false);
      });
  }

  useEffect(() => {
    loadAccounts();
  }, [connected, isPending]);

  useEffect(() => {
    if (disconnectTarget === null) {
      setDisconnectMappings([]);
      setDisconnectMappingsLoaded(false);
      return;
    }
    setDisconnectMappingsLoaded(false);
    let active = true;
    const controller = new AbortController();
    api.get<SyncMappingResponse[]>('/sync-mappings', { signal: controller.signal })
      .then((all) => {
        if (!active) return;
        const affected = all.filter(
          m =>
            m.sourceCalendar.accountEmail === disconnectTarget.email
            || m.destinationCalendar.accountEmail === disconnectTarget.email,
        );
        setDisconnectMappings(affected);
        setDisconnectMappingsLoaded(true);
      })
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        if (!active) return;
        setDisconnectMappings([]);
        setDisconnectMappingsLoaded(true);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [disconnectTarget]);

  async function connectProvider(provider: 'google' | 'microsoft', accountId?: string): Promise<void> {
    setConnecting(provider);
    try {
      const params = new URLSearchParams({ from: '/accounts' });
      if (accountId !== undefined) {
        params.set('accountId', accountId);
      }
      const { url } = await api.get<{ url: string }>(`/accounts/connect/${provider}?${params.toString()}`);
      window.location.href = url;
    }
    catch (err) {
      sessionStorage.removeItem('calcloak_reconnect');
      toast.error(getUserFriendlyError(err, t('accounts.oauth_error')));
      setConnecting(null);
    }
  }

  async function handleDisconnect(): Promise<void> {
    if (disconnectTarget === null) {
      return;
    }
    setDisconnecting(true);
    setDisconnectCleanupState('in-progress');
    try {
      await api.post(`/accounts/${disconnectTarget.id}/cleanup`);
      setAccounts(prev => prev.filter(a => a.id !== disconnectTarget.id));
      toast.success(t('accounts.account_disconnected_with_cleanup'));
      setDisconnectTarget(null);
      setDisconnectCleanupState('idle');
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('accounts.load_error_title')));
      setDisconnectCleanupState('idle');
    }
    finally {
      setDisconnecting(false);
    }
  }

  async function handlePauseAllInstead(): Promise<void> {
    if (disconnectMappings.length === 0) {
      // No mappings to pause — navigate to /mappings so user can manage from there
      setDisconnectTarget(null);
      void navigate('/mappings');
      return;
    }
    setDisconnectTarget(null);
    const results = await Promise.allSettled(
      disconnectMappings.map(m => api.post(`/sync-mappings/${m.id}/pause`)),
    );
    const failed = results.filter(r => r.status === 'rejected').length;
    if (failed === 0) {
      toast.success(t('mappings.pause_success'));
    }
    else {
      toast.error(t('mappings.pause_failed'));
    }
  }

  function statusLabel(status: string): string {
    if (status === 'active' || status === 'connected') {
      return t('accounts.status_connected');
    }
    if (status === 'needs_reauth') {
      return t('accounts.status_reauth');
    }
    return status.charAt(0).toUpperCase() + status.slice(1);
  }

  return (
    <AuthenticatedLayout>
      {/* Page header */}
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
          {t('accounts.title')}
        </h1>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger asChild>
              <span className="sm:w-auto w-full">
                <ConnectAccountDropdown
                  align="end"
                  connecting={isPending ? null : connecting}
                  onConnect={isPending
                    ? () => { document.getElementById('invite-banner')?.querySelector('input')?.focus(); }
                    : (provider) => { void connectProvider(provider); }}
                  buttonClassName="sm:w-auto w-full"
                  disabled={isPending}
                  ariaDescribedBy={isPending ? 'connect-account-disabled-hint' : undefined}
                />
              </span>
            </TooltipTrigger>
            {isPending && (
              <TooltipContent id="connect-account-disabled-hint">
                {t('invite.disabled_cta_tooltip')}
              </TooltipContent>
            )}
          </Tooltip>
        </TooltipProvider>
      </div>

      {/* Content */}
      {loading
        ? (
            <div
              aria-busy="true"
              aria-label={t('accounts.title')}
              className="overflow-hidden divide-y divide-subtle rounded-xl border border-subtle bg-surface"
            >
              <AccountRowSkeleton />
              <AccountRowSkeleton />
            </div>
          )
        : loadError !== null
          ? (
              <Alert variant="error">
                <AlertTitle>{t('accounts.load_error_title')}</AlertTitle>
                <AlertDescription>
                  {loadError}
                  {' '}
                  <button
                    type="button"
                    className="cursor-pointer underline underline-offset-2"
                    onClick={loadAccounts}
                  >
                    {t('common.retry')}
                  </button>
                </AlertDescription>
              </Alert>
            )
          : accounts.length === 0
            ? (
                <EmptyState
                  icon={<Link2 className="h-8 w-8" aria-hidden="true" />}
                  heading={t('accounts.no_accounts_title')}
                  description={t('accounts.no_accounts_body')}
                  action={isPending
                    ? undefined
                    : {
                        label: t('accounts.connect_account'),
                        onClick: () => { void connectProvider('google'); },
                      }}
                />
              )
            : (
                <div className="overflow-hidden divide-y divide-subtle rounded-xl border border-subtle bg-surface">
                  {accounts.map((account) => {
                    const needsReauth = account.status === 'needs_reauth' || account.status === 'error';
                    return (
                      <div key={account.id} className="flex items-center gap-3 px-5 py-4 transition-colors hover:bg-surface-hover">
                        {/* Provider icon — centered against the full text block */}
                        <ProviderIcon provider={account.provider} />
                        {/* Text block: email + metadata + warning */}
                        <div className="min-w-0 flex-1">
                          <h2 className="truncate font-medium text-primary">
                            {account.email}
                          </h2>
                          {/* Metadata: status badge + provider name + calendar count */}
                          <div className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-sm text-secondary">
                            <Badge variant={statusBadgeVariant(account.status)} dot>
                              <span className="sr-only">{t('common.status_label')}</span>
                              {statusLabel(account.status)}
                            </Badge>
                            <span className="text-muted" aria-hidden="true">·</span>
                            <span>{account.provider === 'google' ? t('accounts.google_label') : t('accounts.microsoft_label')}</span>
                            <span className="text-muted" aria-hidden="true">·</span>
                            <span>{t('accounts.calendar_count', { count: account.calendarCount })}</span>
                          </div>
                        </div>
                        {/* Actions — centered against the full text block */}
                        <div className="flex shrink-0 items-center gap-2">
                          {needsReauth && (
                            <Button
                              variant="default"
                              size="sm"
                              onClick={() => {
                                sessionStorage.setItem('calcloak_reconnect', '1');
                                void connectProvider(account.provider as 'google' | 'microsoft', account.id);
                              }}
                              disabled={connecting !== null}
                            >
                              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                              {t('accounts.reconnect')}
                            </Button>
                          )}
                          <button
                            type="button"
                            className="flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1.5 text-sm text-secondary transition-colors hover:bg-error-subtle hover:text-error"
                            onClick={() => { setDisconnectTarget(account); }}
                          >
                            <Unplug className="h-3.5 w-3.5" aria-hidden="true" />
                            {t('common.disconnect')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

      {/* Disconnect confirmation dialog */}
      <Dialog
        open={disconnectTarget !== null}
        onOpenChange={(open) => {
          if (!open && !disconnecting) {
            setDisconnectTarget(null);
            setDisconnectCleanupState('idle');
          }
        }}
      >
        <DialogContent>
          {disconnectCleanupState === 'in-progress'
            ? (
                <>
                  <div className="flex flex-col items-center gap-3 py-4 text-center">
                    <RefreshCw className="h-8 w-8 animate-spin text-muted" aria-hidden="true" />
                    <p className="text-sm text-secondary">{t('accounts.cleanup_in_progress')}</p>
                  </div>
                </>
              )
            : (
                <>
                  <DialogHeader>
                    <DialogTitle>
                      {t('accounts.disconnect_title', { email: disconnectTarget?.email ?? '' })}
                    </DialogTitle>
                    <DialogDescription>
                      {t('accounts.disconnect_description')}
                    </DialogDescription>
                  </DialogHeader>
                  <DialogBody>
                    {disconnectMappings.length > 0 && (
                      <div className="mb-4">
                        <ul className="space-y-2">
                          {disconnectMappings.slice(0, 5).map(m => (
                            <li key={m.id} className="flex items-center gap-2 text-sm text-primary">
                              <Link2 className="h-3 w-3 shrink-0 text-muted" aria-hidden="true" />
                              {m.sourceCalendar.name}
                              {' → '}
                              {m.destinationCalendar.name}
                            </li>
                          ))}
                        </ul>
                        {disconnectMappings.length > 5 && (
                          <p className="mt-2 text-sm text-secondary">
                            {t('accounts.mappings_more', { count: disconnectMappings.length - 5 })}
                          </p>
                        )}
                        <p className="mt-2 text-sm text-secondary">
                          {t('accounts.disconnect_mappings_summary', { count: disconnectMappings.length })}
                        </p>
                      </div>
                    )}
                    <p
                      role="note"
                      className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground"
                    >
                      {t('accounts.disconnect_visibility_warning')}
                    </p>
                  </DialogBody>
                  <DialogFooter
                    leftSlot={(
                      <button
                        type="button"
                        className="cursor-pointer text-sm text-secondary underline underline-offset-2 transition-colors hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:opacity-50"
                        onClick={() => { void handlePauseAllInstead(); }}
                        disabled={disconnecting || !disconnectMappingsLoaded}
                      >
                        {t('mappings.pause_instead_cta')}
                      </button>
                    )}
                  >
                    <Button
                      variant="default"
                      onClick={() => {
                        setDisconnectTarget(null);
                      }}
                      disabled={disconnecting}
                    >
                      {t('common.cancel')}
                    </Button>
                    <Button
                      variant="destructive"
                      onClick={() => { void handleDisconnect(); }}
                      disabled={disconnecting}
                    >
                      {disconnecting
                        ? (
                            <>
                              <Spinner />
                              {t('accounts.disconnecting')}
                            </>
                          )
                        : t('accounts.disconnect_button')}
                    </Button>
                  </DialogFooter>
                </>
              )}
        </DialogContent>
      </Dialog>
    </AuthenticatedLayout>
  );
}
