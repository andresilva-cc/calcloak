import { Mail, MailCheck } from 'lucide-react';
import type { FormEvent } from 'react';
import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link, useNavigate } from 'react-router-dom';
import { toast } from 'sonner';
import { Trans, useTranslation } from 'react-i18next';

import { api, ApiError } from '../api.js';
import { useAuth } from '../AuthContext.js';
import { usePostLoginRedirect } from '../hooks/usePostLoginRedirect.js';
import { OtpInput } from '../components/OtpInput.js';
import { AuthCard } from '../components/AuthCard.js';
import { PublicLayout } from '../components/layouts/PublicLayout.js';
import { Alert } from '../components/ui/alert.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { Label } from '../components/ui/label.js';
import { Spinner } from '../components/ui/spinner.js';

import { SESSION_EMAIL_KEY } from '../auth-constants.js';
import { getPrivacyUrl, getTermsUrl } from '../lib/support.js';

const RESEND_COOLDOWN_MS = 60_000;

type PageState = 'form' | 'sent';

export function MagicLinkPage(): React.ReactElement {
  const { t } = useTranslation();
  const termsUrl = getTermsUrl();
  const privacyUrl = getPrivacyUrl();
  const { login } = useAuth();
  const navigate = useNavigate();
  const postLoginRedirect = usePostLoginRedirect();

  const [pageState, setPageState] = useState<PageState>('form');
  const [email, setEmail] = useState('');
  const [emailError, setEmailError] = useState<string | null>(null);
  const [alertError, setAlertError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Sent-state specific
  const [cooldownRemaining, setCooldownRemaining] = useState(0);
  const [resendConfirmed, setResendConfirmed] = useState(false);
  const [showOtp, setShowOtp] = useState(false);
  const [otpDigits, setOtpDigits] = useState<string[]>(Array(6).fill(''));
  const [otpError, setOtpError] = useState<string | null>(null);
  const [otpLocked, setOtpLocked] = useState(false);
  const [otpVerifying, setOtpVerifying] = useState(false);

  // Absolute end timestamp — survives tab backgrounding
  const cooldownEndRef = useRef<number>(0);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);

  function startCooldown(): void {
    cooldownEndRef.current = Date.now() + RESEND_COOLDOWN_MS;
    setCooldownRemaining(Math.ceil(RESEND_COOLDOWN_MS / 1000));
  }

  useEffect(() => {
    if (cooldownRemaining <= 0) {
      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      return;
    }

    const endMs = cooldownEndRef.current;

    function tick(): void {
      const remaining = Math.max(0, Math.ceil((endMs - Date.now()) / 1000));
      setCooldownRemaining(remaining);
      if (remaining <= 0 && intervalRef.current !== null) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
    }

    intervalRef.current = setInterval(tick, 1000);
    document.addEventListener('visibilitychange', tick);
    window.addEventListener('focus', tick);

    return () => {
      if (intervalRef.current !== null) {
        clearInterval(intervalRef.current);
        intervalRef.current = null;
      }
      document.removeEventListener('visibilitychange', tick);
      window.removeEventListener('focus', tick);
    };
  }, [cooldownRemaining]);

  async function sendMagicLink(emailToSend: string): Promise<boolean> {
    try {
      await api.post('/auth/magic-link', { email: emailToSend });
      return true;
    }
    catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setAlertError(t('auth.magic_link.rate_limited'));
      }
      else {
        toast.error(t('auth.magic_link.server_error'));
      }
      return false;
    }
  }

  async function handleSubmit(e: FormEvent<HTMLFormElement>): Promise<void> {
    e.preventDefault();
    setEmailError(null);
    setAlertError(null);

    if (!email.trim() || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setEmailError(t('auth.magic_link.invalid_email'));
      return;
    }

    setSubmitting(true);
    const ok = await sendMagicLink(email.trim());
    setSubmitting(false);

    if (ok) {
      sessionStorage.setItem(SESSION_EMAIL_KEY, email.trim());
      startCooldown();
      setPageState('sent');
    }
  }

  async function handleResend(): Promise<void> {
    setAlertError(null);
    setResendConfirmed(false);
    const ok = await sendMagicLink(email);
    if (ok) {
      startCooldown();
      setResendConfirmed(true);
    }
  }

  async function handleOtpComplete(code: string): Promise<void> {
    setOtpError(null);
    setOtpVerifying(true);
    try {
      const storedEmail = sessionStorage.getItem(SESSION_EMAIL_KEY) ?? email;
      const result = await api.post<{ accessToken: string }>('/auth/verify', {
        email: storedEmail,
        code,
      });
      flushSync(() => {
        login(result.accessToken);
      });
      // pending_invite users are routed to /dashboard (which shows the invite UI)
      await postLoginRedirect();
    }
    catch (err) {
      if (err instanceof ApiError && err.status === 429) {
        setOtpLocked(true);
      }
      else {
        setOtpError(t('auth.otp.error_invalid'));
        setOtpDigits(Array(6).fill(''));
      }
    }
    finally {
      setOtpVerifying(false);
    }
  }

  function handleStartOver(): void {
    setPageState('form');
    setEmail('');
    setAlertError(null);
    setEmailError(null);
    setOtpDigits(Array(6).fill(''));
    setOtpError(null);
    setOtpLocked(false);
    sessionStorage.removeItem(SESSION_EMAIL_KEY);
  }

  if (pageState === 'sent') {
    const mins = Math.floor(cooldownRemaining / 60);
    const secs = cooldownRemaining % 60;
    const countdown = `${mins.toString()}:${String(secs).padStart(2, '0')}`;

    return (
      <PublicLayout>
        {/* aria-live region announces the state change to screen readers */}
        <div aria-live="polite" className="sr-only">
          {t('auth.magic_link.sent_title')}
        </div>
        <AuthCard title={t('auth.magic_link.sent_title')}>
          {alertError !== null && (
            <Alert variant="error" className="mb-5">
              {alertError}
            </Alert>
          )}

          <div className="flex flex-col items-center gap-4 py-2 text-center">
            <div className="flex h-12 w-12 items-center justify-center rounded-full bg-accent-subtle">
              <MailCheck className="h-6 w-6 text-accent" aria-hidden="true" />
            </div>
            <p className="text-sm text-secondary">
              {t('auth.magic_link.sent_body', { email })}
            </p>
            <p className="text-xs text-muted">
              {t('auth.magic_link.sent_generic_note')}
            </p>
          </div>

          <div className="mt-6 space-y-3">
            {!showOtp && (
              <Button
                type="button"
                variant="default"
                size="lg"
                className="w-full"
                onClick={() => { setShowOtp(true); }}
              >
                {t('auth.magic_link.enter_code_instead')}
              </Button>
            )}

            {showOtp && (
              <div className="mt-2">
                <OtpInput
                  value={otpDigits}
                  onChange={setOtpDigits}
                  onComplete={(code) => { void handleOtpComplete(code); }}
                  error={otpError}
                  locked={otpLocked}
                  verifying={otpVerifying}
                  onRequestNewLink={() => { void navigate('/login'); }}
                />
              </div>
            )}
          </div>

          <div className="my-6 border-t border-subtle" />

          <div className="flex flex-col items-center gap-2 text-center">
            {resendConfirmed && (
              <p aria-live="polite" className="text-sm text-success-foreground">
                {t('auth.magic_link.resend_confirmed')}
              </p>
            )}
            <Button
              type="button"
              variant="link"
              disabled={cooldownRemaining > 0}
              onClick={() => { void handleResend(); }}
            >
              {cooldownRemaining > 0
                ? t('auth.magic_link.resend_cooldown', { seconds: countdown })
                : t('auth.magic_link.resend')}
            </Button>
            <Link
              to="/login"
              className="text-sm text-accent hover:text-accent-hover"
              onClick={handleStartOver}
            >
              {t('auth.magic_link.start_over')}
            </Link>
          </div>
        </AuthCard>
      </PublicLayout>
    );
  }

  return (
    <PublicLayout>
      <AuthCard title={t('auth.magic_link.page_title')}>
        {alertError !== null && (
          <Alert variant="error" className="mb-5">
            {alertError}
          </Alert>
        )}

        <p className="mb-6 text-center text-sm text-secondary">
          {t('auth.magic_link.passwordless_explainer')}
        </p>

        <form
          onSubmit={(e) => { void handleSubmit(e); }}
          className="space-y-5"
          noValidate
        >
          <div className="space-y-1.5">
            <Label htmlFor="email">{t('auth.magic_link.email_label')}</Label>
            <Input
              id="email"
              type="email"
              inputMode="email"
              autoComplete="email"
              autoFocus
              required
              placeholder={t('auth.magic_link.email_placeholder')}
              value={email}
              onChange={(e) => { setEmail(e.target.value); }}
              disabled={submitting}
              leftIcon={<Mail className="h-4 w-4" aria-hidden="true" />}
              error={emailError !== null}
              aria-describedby={emailError !== null ? 'email-error' : undefined}
            />
            {emailError !== null && (
              <p id="email-error" aria-live="polite" className="text-xs text-error">
                {emailError}
              </p>
            )}
          </div>

          <Button
            type="submit"
            variant="primary"
            size="lg"
            disabled={submitting}
            className="w-full"
          >
            {submitting
              ? (
                  <>
                    <Spinner />
                    {t('auth.magic_link.submitting')}
                  </>
                )
              : t('auth.magic_link.submit')}
          </Button>
        </form>

        {termsUrl !== null && privacyUrl !== null && (
          <p className="mt-6 text-center text-xs text-muted">
            <Trans
              i18nKey="auth.magic_link.legal_microcopy"
              components={{
                terms: (
                  <a
                    href={termsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-accent underline underline-offset-2 hover:text-accent-hover"
                  />
                ),
                privacy: (
                  <a
                    href={privacyUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-accent underline underline-offset-2 hover:text-accent-hover"
                  />
                ),
              }}
            />
          </p>
        )}
      </AuthCard>
    </PublicLayout>
  );
}
