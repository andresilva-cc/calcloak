import { ChevronDown, X } from 'lucide-react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import type { AccountResponse } from '@calcloak/shared/types';

import { api } from '../api.js';
import { useFinishOAuthConnection } from '../hooks/useFinishOAuthConnection.js';
import { getUserFriendlyError } from '../lib/error.js';
import { WizardLayout } from '../components/layouts/WizardLayout.js';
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
import { Spinner } from '../components/ui/spinner.js';

type Account = AccountResponse;

function ProviderIcon({ provider }: { provider: string }): React.ReactElement {
  if (provider === 'google') {
    return (
      <span
        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-subtle bg-surface-active text-muted"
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
      className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-subtle bg-surface-active text-muted"
      aria-hidden="true"
    >
      <svg className="h-3.5 w-3.5" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M1 1h10v10H1V1zm12 0h10v10H13V1zM1 13h10v10H1V13zm12 0h10v10H13V13z" />
      </svg>
    </span>
  );
}

function AccountRowSkeleton(): React.ReactElement {
  return (
    <div className="flex items-center gap-3 py-4 px-6" aria-hidden="true">
      <div className="h-6 w-6 animate-pulse rounded-full bg-surface-hover" />
      <div className="h-4 w-48 animate-pulse rounded bg-surface-hover" />
      <div className="ml-auto h-5 w-20 animate-pulse rounded-full bg-surface-hover" />
      <div className="h-8 w-8 animate-pulse rounded-lg bg-surface-hover" />
    </div>
  );
}

export function SetupAccountsPage(): React.ReactElement {
  const { t: tTyped } = useTranslation();
  // Cast to loose type to allow new i18n keys not yet in the locale file
  const t = tTyped as unknown as (key: string, options?: Record<string, unknown>) => string;
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState<'google' | 'microsoft' | null>(null);
  const [disconnectTarget, setDisconnectTarget] = useState<Account | null>(null);
  const [disconnecting, setDisconnecting] = useState(false);

  const connected = searchParams.get('connected');
  const oauthError = searchParams.get('error');
  useFinishOAuthConnection();
  const oauthHandledRef = useRef(false);

  const wizardSteps = [
    { label: t('setup.wizard_steps.accounts') },
    { label: t('setup.wizard_steps.calendars') },
    { label: t('setup.wizard_steps.mappings') },
    { label: t('setup.wizard_steps.confirm') },
  ];

  useEffect(() => {
    if (oauthHandledRef.current) return;
    if (oauthError === null && connected === null) return;
    oauthHandledRef.current = true;
    if (oauthError !== null) {
      if (oauthError === 'oauth_cancelled') {
        toast.warning(t('setup.accounts.oauth_cancelled'));
      }
      else if (oauthError === 'identity_unavailable') {
        toast.warning(t('setup.accounts.oauth_identity_unavailable'));
      }
      else if (oauthError === 'oauth_session_mismatch') {
        toast.error(t('setup.accounts.oauth_session_mismatch'));
      }
      else {
        toast.error(t('setup.accounts.oauth_error'));
      }
    }
    if (connected !== null) {
      const provider = connected === 'google' ? t('setup.accounts.google_label') : t('setup.accounts.microsoft_label');
      toast.success(t('setup.accounts.provider_connected', { provider }));
    }
    const url = new URL(window.location.href);
    url.searchParams.delete('connected');
    url.searchParams.delete('error');
    window.history.replaceState({}, '', url.pathname + url.search + url.hash);
  }, [connected, oauthError, t]);

  function loadAccounts(): void {
    setLoading(true);
    api.get<Account[]>('/accounts')
      .then((data) => {
        setAccounts(data);
        setLoadError(null);
      })
      .catch((err) => {
        setLoadError(getUserFriendlyError(err, t('setup.accounts.load_error_title')));
      })
      .finally(() => {
        setLoading(false);
      });
  }

  useEffect(() => {
    loadAccounts();
  }, [connected]);

  async function connectGoogle(): Promise<void> {
    setConnecting('google');
    try {
      const { url } = await api.get<{ url: string }>('/accounts/connect/google');
      window.location.href = url;
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('setup.accounts.oauth_error')));
      setConnecting(null);
    }
  }

  async function connectMicrosoft(): Promise<void> {
    setConnecting('microsoft');
    try {
      const { url } = await api.get<{ url: string }>('/accounts/connect/microsoft');
      window.location.href = url;
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('setup.accounts.oauth_error')));
      setConnecting(null);
    }
  }

  async function handleDisconnect(): Promise<void> {
    if (disconnectTarget === null) {
      return;
    }
    setDisconnecting(true);
    try {
      await api.post(`/accounts/${disconnectTarget.id}/cleanup`);
      setAccounts(prev => prev.filter(a => a.id !== disconnectTarget.id));
      setDisconnectTarget(null);
    }
    catch (err) {
      toast.error(getUserFriendlyError(err, t('setup.accounts.load_error_title')));
    }
    finally {
      setDisconnecting(false);
    }
  }

  return (
    <WizardLayout steps={wizardSteps} currentStep={1}>
      <div className="space-y-6">
        <div>
          <h1 className="font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
            {t('setup.accounts.title')}
          </h1>
          <p className="mt-2 text-sm text-secondary">
            {t('setup.accounts.subtitle')}
          </p>
        </div>

        <div className="rounded-xl border border-subtle bg-surface px-4 py-3">
          <p className="text-sm text-secondary">
            {t('setup.accounts.intro')}
          </p>
        </div>

        {loading
          ? (
              <div
                aria-busy="true"
                aria-label={t('setup.accounts.title')}
                className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle"
              >
                <AccountRowSkeleton />
                <AccountRowSkeleton />
              </div>
            )
          : loadError !== null
            ? (
                <Alert variant="error">
                  <AlertTitle>{t('setup.accounts.load_error_title')}</AlertTitle>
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
            : (
                <>
                  {accounts.length > 0 && (
                    <div className="overflow-hidden rounded-xl border border-subtle bg-surface divide-y divide-subtle">
                      {accounts.map(account => (
                        <div
                          key={account.id}
                          className="flex items-center gap-3 py-4 px-6"
                        >
                          <ProviderIcon provider={account.provider} />
                          <span className="flex-1 text-sm font-medium text-primary">
                            {account.email}
                          </span>
                          <Badge variant="success">
                            <span className="sr-only">{t('common.status_label')}</span>
                            {t('setup.accounts.connected_badge')}
                          </Badge>
                          <Button
                            variant="ghost"
                            size="icon-sm"
                            aria-label={t('setup.accounts.disconnect_aria', { email: account.email })}
                            onClick={() => { setDisconnectTarget(account); }}
                          >
                            <X className="h-4 w-4" aria-hidden="true" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}

                  {accounts.length === 0 && (
                    <Alert variant="info">
                      <AlertTitle>{t('setup.accounts.privacy_title')}</AlertTitle>
                      <AlertDescription>
                        {t('setup.accounts.privacy_body')}
                      </AlertDescription>
                    </Alert>
                  )}

                  {accounts.length === 0
                    ? (
                        <div className="space-y-3">
                          <Button
                            variant="default"
                            className="w-full gap-2"
                            onClick={() => { void connectGoogle(); }}
                            disabled={connecting !== null}
                          >
                            {connecting === 'google'
                              ? (
                                  <>
                                    <Spinner />
                                    {t('setup.accounts.connecting')}
                                  </>
                                )
                              : (
                                  <>
                                    <span
                                      className="flex h-4 w-4 items-center justify-center rounded-full border border-subtle bg-surface-active text-muted"
                                      aria-hidden="true"
                                    >
                                      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                        <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
                                      </svg>
                                    </span>
                                    {t('setup.accounts.connect_google')}
                                  </>
                                )}
                          </Button>
                          <Button
                            variant="default"
                            className="w-full gap-2"
                            onClick={() => { void connectMicrosoft(); }}
                            disabled={connecting !== null}
                          >
                            {connecting === 'microsoft'
                              ? (
                                  <>
                                    <Spinner />
                                    {t('setup.accounts.connecting')}
                                  </>
                                )
                              : (
                                  <>
                                    <span
                                      className="flex h-4 w-4 items-center justify-center rounded-md border border-subtle bg-surface-active text-muted"
                                      aria-hidden="true"
                                    >
                                      <svg className="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                        <path d="M1 1h10v10H1V1zm12 0h10v10H13V1zM1 13h10v10H1V13zm12 0h10v10H13V13z" />
                                      </svg>
                                    </span>
                                    {t('setup.accounts.connect_microsoft')}
                                  </>
                                )}
                          </Button>
                        </div>
                      )
                    : (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button variant="default" disabled={connecting !== null}>
                              {connecting !== null
                                ? (
                                    <>
                                      <Spinner />
                                      {t('setup.accounts.connecting')}
                                    </>
                                  )
                                : (
                                    <>
                                      {t('setup.accounts.connect_another')}
                                      <ChevronDown className="h-4 w-4" aria-hidden="true" />
                                    </>
                                  )}
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="start" className="w-56">
                            <DropdownMenuItem onClick={() => { void connectGoogle(); }}>
                              <span
                                className="flex h-4 w-4 items-center justify-center rounded-full border border-subtle bg-surface-active text-muted mr-2"
                                aria-hidden="true"
                              >
                                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                  <path d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92a5.06 5.06 0 0 1-2.2 3.32v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.1z M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.07H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.93l2.85-2.22.81-.62z M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.07l3.66 2.84c.87-2.6 3.3-4.53 6.16-4.53z" />
                                </svg>
                              </span>
                              {t('setup.accounts.google_label')}
                            </DropdownMenuItem>
                            <DropdownMenuItem onClick={() => { void connectMicrosoft(); }}>
                              <span
                                className="flex h-4 w-4 items-center justify-center rounded-md border border-subtle bg-surface-active text-muted mr-2"
                                aria-hidden="true"
                              >
                                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                                  <path d="M1 1h10v10H1V1zm12 0h10v10H13V1zM1 13h10v10H1V13zm12 0h10v10H13V13z" />
                                </svg>
                              </span>
                              {t('setup.accounts.microsoft_label')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      )}
                </>
              )}

        <div className="flex justify-end pt-2">
          <Button
            variant="primary"
            onClick={() => { void navigate('/setup/calendars'); }}
            disabled={accounts.length === 0 || loading}
          >
            {t('setup.accounts.continue')}
          </Button>
        </div>
      </div>

      <Dialog
        open={disconnectTarget !== null}
        onOpenChange={(open) => {
          if (!open && !disconnecting) {
            setDisconnectTarget(null);
          }
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {t('setup.accounts.disconnect_title', { email: disconnectTarget?.email ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {t('setup.accounts.disconnect_description')}
            </DialogDescription>
          </DialogHeader>
          <DialogBody>
            <p
              role="note"
              className="flex items-start gap-1.5 rounded-md border border-warning/20 bg-warning-subtle px-3 py-2 text-xs text-warning-foreground"
            >
              {t('setup.accounts.disconnect_visibility_warning')}
            </p>
          </DialogBody>
          <DialogFooter>
            <Button
              variant="ghost"
              onClick={() => { setDisconnectTarget(null); }}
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
                      {t('setup.accounts.disconnecting')}
                    </>
                  )
                : t('common.disconnect')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </WizardLayout>
  );
}
