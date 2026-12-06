import { Sparkles } from 'lucide-react';
import type React from 'react';
import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from './ui/button.js';

import { useAuth } from '../AuthContext.js';
import { api, ApiError } from '../api.js';

export function InviteBanner(): React.ReactElement | null {
  const { t } = useTranslation();
  const { isPending, refetchMe } = useAuth();
  const inputId = useId();
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [isError, setIsError] = useState(false);

  const messageId = `${inputId}-message`;

  if (!isPending) {
    return null;
  }

  async function handleSubmit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (!code.trim()) return;
    setSubmitting(true);
    setMessage(null);
    try {
      await api.post('/invite/redeem', { code: code.trim() });
      setMessage(t('invite.success'));
      setIsError(false);
      await refetchMe();
    }
    catch (err) {
      setIsError(true);
      if (err instanceof ApiError) {
        if (err.status === 429) {
          setMessage(t('invite.rate_limited'));
        }
        else if (err.status === 422 || err.code === 'INVALID_INVITE_CODE') {
          setMessage(t('invite.invalid_code'));
        }
        else {
          setMessage(t('invite.generic_error'));
        }
      }
      else {
        setMessage(t('invite.generic_error'));
      }
    }
    finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      role="region"
      aria-label={t('invite.banner_title')}
      id="invite-banner"
      className="border-b border-accent/20 bg-accent/5 px-4 py-3 sm:px-6"
    >
      <div className="mx-auto max-w-2xl">
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-4">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Sparkles className="h-4 w-4 shrink-0 self-center text-accent" aria-hidden="true" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-primary">
                {t('invite.banner_title')}
              </p>
              <p className="text-xs text-secondary">
                {t('invite.banner_body')}
              </p>
            </div>
          </div>
          <form
            onSubmit={(e) => { void handleSubmit(e); }}
            className="flex items-center gap-2"
          >
            <label htmlFor={inputId} className="sr-only">
              {t('invite.code_placeholder')}
            </label>
            <input
              id={inputId}
              type="text"
              value={code}
              onChange={(e) => { setCode(e.target.value.toUpperCase()); }}
              placeholder={t('invite.code_placeholder')}
              disabled={submitting}
              autoCapitalize="characters"
              autoComplete="off"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={isError ? true : undefined}
              aria-describedby={message !== null ? messageId : undefined}
              className="h-8 w-36 rounded-md border border-subtle bg-surface px-2.5 text-xs font-mono text-primary placeholder-secondary focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent disabled:opacity-50 sm:w-40"
            />
            <Button type="submit" variant="primary" size="sm" disabled={submitting || !code.trim()}>
              {submitting ? t('invite.submitting') : t('invite.submit')}
            </Button>
          </form>
        </div>
        {message !== null && (
          <p
            id={messageId}
            role="status"
            className={`mt-1.5 pl-6 text-xs ${isError ? 'text-error' : 'text-success'}`}
          >
            {message}
          </p>
        )}
      </div>
    </div>
  );
}
