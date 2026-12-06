import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Navigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { api } from '../api.js';
import { getUserFriendlyError } from '../lib/error.js';
import { Alert, AlertDescription } from '../components/ui/alert.js';
import { Button } from '../components/ui/button.js';
import { Spinner } from '../components/ui/spinner.js';

type RedirectTarget = '/setup/accounts' | '/mappings' | null;

export function SetupRedirectPage(): React.ReactElement {
  const { t } = useTranslation();
  const [target, setTarget] = useState<RedirectTarget>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const cancelledRef = useRef(false);

  const determineRedirect = useCallback((): void => {
    cancelledRef.current = false;
    setFetchError(null);
    setTarget(null);

    void (async () => {
      try {
        const mappingsRes = await api.get<Array<{ id: string }>>('/sync-mappings');

        if (cancelledRef.current) {
          return;
        }

        if (mappingsRes.length === 0) {
          setTarget('/setup/accounts');
        }
        else {
          setTarget('/mappings');
        }
      }
      catch (err) {
        if (!cancelledRef.current) {
          setFetchError(getUserFriendlyError(err, t('errors.failed_setup_status')));
        }
      }
    })();
  }, [t]);

  useEffect(() => {
    determineRedirect();
    return () => {
      cancelledRef.current = true;
    };
  }, [determineRedirect]);

  if (fetchError !== null) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas px-4">
        <div className="w-full max-w-sm space-y-4 text-center">
          <Alert variant="error">
            <AlertDescription>{fetchError}</AlertDescription>
          </Alert>
          <Button variant="primary" onClick={determineRedirect}>{t('common.retry')}</Button>
        </div>
      </div>
    );
  }

  if (target === null) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-canvas">
        <Spinner className="h-6 w-6 text-muted" />
      </div>
    );
  }

  return <Navigate to={target} replace />;
}
