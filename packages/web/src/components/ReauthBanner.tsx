import { X } from 'lucide-react';
import type React from 'react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import type { AccountResponse } from '@calcloak/shared/types';

import { api } from '../api.js';
import { reconnectAccount } from '../lib/reconnect.js';

const SESSION_KEY = 'calcloak_reauth_banner_dismissed';

function isDismissed(): boolean {
  try {
    return sessionStorage.getItem(SESSION_KEY) === '1';
  }
  catch {
    return false;
  }
}

function setDismissed(): void {
  try {
    sessionStorage.setItem(SESSION_KEY, '1');
  }
  catch {
    // ignore
  }
}

export function ReauthBanner(): React.ReactElement | null {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [brokenAccounts, setBrokenAccounts] = useState<AccountResponse[]>([]);
  const [dismissed, setDismissedState] = useState(() => isDismissed());
  const [connecting, setConnecting] = useState(false);

  useEffect(() => {
    let active = true;
    api.get<AccountResponse[]>('/accounts')
      .then((accounts) => {
        if (!active) return;
        if (!Array.isArray(accounts)) return;
        setBrokenAccounts(accounts.filter(a => a.status === 'needs_reauth' || a.status === 'error'));
      })
      .catch(() => {
        // silently ignore — banner is non-critical
      });
    return () => {
      active = false;
    };
  }, []);

  if (dismissed || brokenAccounts.length === 0) {
    return null;
  }

  const count = brokenAccounts.length;
  const message = t(count === 1 ? 'accounts.reauth_banner_one' : 'accounts.reauth_banner_other', { count });

  async function handleCta(): Promise<void> {
    if (count > 1) {
      void navigate('/accounts');
      return;
    }
    const account = brokenAccounts[0];
    if (account === undefined) return;
    setConnecting(true);
    const err = await reconnectAccount(account.provider as 'google' | 'microsoft', account.id);
    if (err !== null) {
      toast.error(err);
      setConnecting(false);
    }
  }

  function handleDismiss(): void {
    setDismissed();
    setDismissedState(true);
  }

  return (
    <div
      role="alert"
      className="flex items-center gap-3 border-b border-warning/20 bg-warning-subtle px-6 py-2.5 sm:px-8"
    >
      <p className="min-w-0 flex-1 text-sm text-warning-foreground">
        {message}
      </p>
      <button
        type="button"
        className="shrink-0 cursor-pointer rounded-md px-3 py-1 text-sm font-medium text-warning-foreground ring-1 ring-warning/30 transition-colors hover:bg-warning/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas disabled:pointer-events-none disabled:opacity-50"
        onClick={() => { void handleCta(); }}
        disabled={connecting}
      >
        {t('accounts.reauth_banner_cta')}
      </button>
      <button
        type="button"
        aria-label={t('accounts.reauth_banner_dismiss')}
        className="shrink-0 cursor-pointer rounded-md p-1.5 text-warning-foreground/70 transition-colors hover:bg-warning/10 hover:text-warning-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas"
        onClick={handleDismiss}
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );
}
