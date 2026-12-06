import { AlertCircle } from 'lucide-react';
import type React from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { Button } from '../components/ui/button.js';
import { getSupportMailto } from '../lib/support.js';

interface GenericErrorPageProps {
  onRetry?: () => void;
}

export function GenericErrorPage({ onRetry }: GenericErrorPageProps): React.ReactElement {
  const { t } = useTranslation();
  const supportMailto = getSupportMailto();
  const navigate = useNavigate();

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 text-center bg-canvas">
      <div className="flex h-16 w-16 items-center justify-center rounded-full bg-error-subtle">
        <AlertCircle className="h-8 w-8 text-error" aria-hidden="true" />
      </div>
      <h1 className="mt-4 text-xl font-semibold text-primary font-heading">
        {t('errors.something_went_wrong')}
      </h1>
      <p className="mt-2 text-sm text-secondary">
        {t('errors.try_again_later')}
      </p>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
        {onRetry !== undefined && (
          <Button variant="primary" onClick={onRetry}>
            {t('errors.retry')}
          </Button>
        )}
        <Button variant="default" onClick={() => { void navigate('/'); }}>
          {t('errors.go_home')}
        </Button>
        {supportMailto !== null && (
          <a
            href={supportMailto}
            className="inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap rounded-lg bg-transparent border-none text-secondary text-sm font-medium underline-offset-4 transition-all duration-[150ms] ease-in-out hover:text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas"
          >
            {t('errors.contact_support')}
          </a>
        )}
      </div>
      {supportMailto !== null && (
        <p className="mt-3 text-xs text-secondary">
          {t('errors.contact_support_hint')}
        </p>
      )}
    </div>
  );
}
