import type React from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { Button } from '../components/ui/button.js';
import { getSupportMailto } from '../lib/support.js';

export function NotFoundPage(): React.ReactElement {
  const { t } = useTranslation();
  const supportMailto = getSupportMailto();
  const navigate = useNavigate();

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-4 text-center bg-canvas">
      <p
        className="bg-[image:var(--gradient-text)] bg-clip-text text-transparent text-5xl font-heading font-extrabold leading-none"
        aria-hidden="true"
      >
        404
      </p>
      <h1 className="mt-4 text-xl font-semibold text-primary font-heading">
        {t('errors.not_found_heading')}
      </h1>
      <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
        <Button variant="primary" onClick={() => { void navigate('/'); }}>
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
    </div>
  );
}
