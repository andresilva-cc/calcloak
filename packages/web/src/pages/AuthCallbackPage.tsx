import type React from 'react';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { toast } from 'sonner';
import { useTranslation } from 'react-i18next';

import { api, ApiError } from '../api.js';
import { useAuth } from '../AuthContext.js';
import { usePostLoginRedirect } from '../hooks/usePostLoginRedirect.js';
import { SESSION_EMAIL_KEY } from '../auth-constants.js';
import { OtpInput } from '../components/OtpInput.js';
import { AuthCard } from '../components/AuthCard.js';
import { PublicLayout } from '../components/layouts/PublicLayout.js';
import { Alert } from '../components/ui/alert.js';
import { Button } from '../components/ui/button.js';
import { Spinner } from '../components/ui/spinner.js';

type CallbackState = 'ready' | 'verifying' | 'success' | 'error' | 'missing_token';

/**
 * IMPORTANT — prefetch-safety rationale:
 * Corporate mail scanners (Outlook Safe Links, Proofpoint, Mimecast, Google)
 * GET-prefetch every link in inbound email before the human clicks. If we
 * consumed the token on mount, the scanner would burn it and the real user
 * would always see "invalid link." Defence: this page renders on GET but makes
 * NO API call until the user clicks "Confirm sign-in". Scanners do not execute
 * JS click handlers and do not POST, so the prefetch is inert.
 */
export function AuthCallbackPage(): React.ReactElement {
  const { t } = useTranslation();
  const { login } = useAuth();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const postLoginRedirect = usePostLoginRedirect();

  // Read token into state immediately, then scrub it from URL/history.
  const [token] = useState<string>(() => {
    const tok = searchParams.get('token') ?? '';
    if (tok !== '') {
      window.history.replaceState(null, '', '/auth/callback');
    }
    return tok;
  });
  const storedEmail = sessionStorage.getItem(SESSION_EMAIL_KEY) ?? '';

  const [callbackState, setCallbackState] = useState<CallbackState>(
    token === '' ? 'missing_token' : 'ready',
  );

  const [showOtp, setShowOtp] = useState(false);
  const [otpDigits, setOtpDigits] = useState<string[]>(Array(6).fill(''));
  const [otpError, setOtpError] = useState<string | null>(null);
  const [otpLocked, setOtpLocked] = useState(false);
  const [otpVerifying, setOtpVerifying] = useState(false);

  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  // Focus the confirm button on mount so keyboard users can act immediately
  useEffect(() => {
    if (callbackState === 'ready') {
      confirmBtnRef.current?.focus();
    }
  }, [callbackState]);

  // Token is consumed ONLY here — on explicit button click (never on mount).
  async function handleConfirm(): Promise<void> {
    setCallbackState('verifying');
    try {
      const result = await api.post<{ accessToken: string }>('/auth/verify', { token });
      setCallbackState('success');
      flushSync(() => {
        login(result.accessToken);
      });
      // pending_invite users are routed to /dashboard (which shows the invite UI)
      await postLoginRedirect();
    }
    catch (err) {
      if (err instanceof ApiError && err.status === 400) {
        setCallbackState('error');
      }
      else {
        toast.error(t('auth.common.server_error'));
        setCallbackState('ready');
      }
    }
  }

  async function handleOtpComplete(code: string): Promise<void> {
    setOtpError(null);
    setOtpVerifying(true);
    try {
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

  if (callbackState === 'missing_token') {
    return (
      <PublicLayout>
        <AuthCard title={t('auth.callback.error_title')}>
          <Alert variant="error" className="mb-5">
            {t('auth.callback.missing_token_body')}
          </Alert>
          <Button
            type="button"
            variant="primary"
            size="lg"
            className="w-full"
            asChild
          >
            <Link to="/login">{t('auth.callback.request_new_link')}</Link>
          </Button>
        </AuthCard>
      </PublicLayout>
    );
  }

  if (callbackState === 'error') {
    return (
      <PublicLayout>
        <AuthCard title={t('auth.callback.error_title')}>
          <Alert variant="error" className="mb-5">
            {t('auth.callback.error_body')}
          </Alert>
          <Button
            type="button"
            variant="primary"
            size="lg"
            className="w-full"
            asChild
          >
            <Link to="/login">{t('auth.callback.request_new_link')}</Link>
          </Button>

          <div className="mt-6 border-t border-subtle pt-6">
            <p className="mb-3 text-center text-sm text-secondary">
              {t('auth.callback.error_otp_prompt')}
            </p>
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
        </AuthCard>
      </PublicLayout>
    );
  }

  if (callbackState === 'success') {
    return (
      <PublicLayout>
        <AuthCard title={t('auth.callback.confirm_title')}>
          <div aria-live="polite" className="flex flex-col items-center gap-4 py-4 text-center">
            <Spinner size="lg" />
            <p className="text-sm text-secondary">{t('auth.callback.redirecting')}</p>
          </div>
        </AuthCard>
      </PublicLayout>
    );
  }

  // ready or verifying
  return (
    <PublicLayout>
      <AuthCard title={t('auth.callback.confirm_title')}>
        <div aria-live="polite">
          {storedEmail !== ''
            ? (
                <p className="mb-6 text-center text-sm text-secondary">
                  {t('auth.callback.confirm_subtext', { email: storedEmail })}
                </p>
              )
            : (
                <p className="mb-6 text-center text-sm text-secondary">
                  {t('auth.callback.confirm_subtext_generic')}
                </p>
              )}

          <Button
            ref={confirmBtnRef}
            type="button"
            variant="gradient-cta"
            size="lg"
            className="w-full"
            disabled={callbackState === 'verifying'}
            onClick={() => { void handleConfirm(); }}
          >
            {callbackState === 'verifying'
              ? (
                  <>
                    <Spinner />
                    {t('auth.callback.verifying')}
                  </>
                )
              : t('auth.callback.confirm_button')}
          </Button>
        </div>

        <div className="mt-6 border-t border-subtle pt-6">
          <p className="mb-3 text-center text-sm text-secondary">
            {t('auth.callback.different_device_prompt')}
          </p>
          {!showOtp
            ? (
                <Button
                  type="button"
                  variant="link"
                  className="w-full justify-center"
                  onClick={() => { setShowOtp(true); }}
                >
                  {t('auth.callback.use_code_instead')}
                </Button>
              )
            : (
                <OtpInput
                  value={otpDigits}
                  onChange={setOtpDigits}
                  onComplete={(code) => { void handleOtpComplete(code); }}
                  error={otpError}
                  locked={otpLocked}
                  verifying={otpVerifying}
                  disabled={callbackState === 'verifying'}
                  onRequestNewLink={() => { void navigate('/login'); }}
                />
              )}
        </div>
      </AuthCard>
    </PublicLayout>
  );
}
