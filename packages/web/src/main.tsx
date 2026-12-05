import * as Sentry from '@sentry/react';
import React, { lazy, Suspense } from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { Toaster } from 'sonner';

// Self-hosted fonts: no request to Google from users' browsers.
import '@fontsource/inter/400.css';
import '@fontsource/inter/500.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/plus-jakarta-sans/500.css';
import '@fontsource/plus-jakarta-sans/600.css';
import '@fontsource/plus-jakarta-sans/700.css';
import '@fontsource/plus-jakarta-sans/800.css';

import { App } from './App.js';
import { AuthProvider } from './AuthContext.js';
import { ToastAnnouncer } from './components/ToastAnnouncer.js';
import './i18n/index.js';
import './index.css';
import { CHUNK_RELOAD_KEY, isChunkLoadError, shouldAutoReloadOnChunkError } from './lib/chunkReload.js';
import { makeChunkErrorBeforeSend } from './lib/sentryBeforeSend.js';

function ChunkLoadFallback(): React.ReactElement {
  function handleReload(): void {
    sessionStorage.setItem(CHUNK_RELOAD_KEY, '1');
    window.location.reload();
  }
  return (
    <div style={{ display: 'flex', minHeight: '100vh', alignItems: 'center', justifyContent: 'center', flexDirection: 'column', gap: '16px', fontFamily: 'sans-serif' }}>
      <p>A new version of the app is available.</p>
      <button type="button" onClick={handleReload} style={{ padding: '8px 20px', cursor: 'pointer' }}>
        Reload to update
      </button>
    </div>
  );
}

function AppErrorFallback({ error }: { error: Error }): React.ReactElement {
  if (shouldAutoReloadOnChunkError(error, sessionStorage)) {
    // Guard already set; auto-reload will not loop.
    window.location.reload();
    return <ChunkLoadFallback />;
  }
  // Chunk error but guard already set (second render after failed reload).
  if (isChunkLoadError(error) && sessionStorage.getItem(CHUNK_RELOAD_KEY) !== null) {
    return <ChunkLoadFallback />;
  }
  return <p>An unexpected error occurred. Please reload the page.</p>;
}

// Vercel Analytics / Speed Insights are opt-in (VITE_VERCEL_ANALYTICS=true) and
// lazy-loaded so they never block the initial chunk. Off by default.
const vercelAnalyticsEnabled = import.meta.env.VITE_VERCEL_ANALYTICS === 'true';
const Analytics = lazy(() =>
  import('@vercel/analytics/react').then(m => ({ default: m.Analytics })),
);
const SpeedInsights = lazy(() =>
  import('@vercel/speed-insights/react').then(m => ({ default: m.SpeedInsights })),
);

// Init Sentry before React renders so all errors are captured from the start.
// Optional: no-ops when VITE_SENTRY_DSN is absent.
if (import.meta.env.VITE_SENTRY_DSN) {
  Sentry.init({
    dsn: import.meta.env.VITE_SENTRY_DSN as string,
    environment: import.meta.env.MODE,
    release: (import.meta.env.VITE_RELEASE_SHA as string | undefined) ?? 'dev',
    sendDefaultPii: false,
    tracesSampleRate: 0.1,
    replaysSessionSampleRate: 0.01,
    replaysOnErrorSampleRate: 1.0,
    integrations: [
      Sentry.browserTracingIntegration(),
      Sentry.replayIntegration(),
    ],
    beforeSend: makeChunkErrorBeforeSend(sessionStorage, Sentry),
  });
}

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('Root element #root not found in the DOM');
}

ReactDOM.createRoot(rootElement).render(
  <React.StrictMode>
    <Sentry.ErrorBoundary fallback={({ error }) => <AppErrorFallback error={error as Error} />}>
      <BrowserRouter>
        <AuthProvider>
          <App />
          <Toaster
            position="top-right"
            theme="dark"
            toastOptions={{
              unstyled: true,
              duration: 5000,
              classNames: {
                toast: 'flex items-center gap-3 rounded-lg border border-emphasis bg-surface px-4 py-3 shadow-md text-sm text-primary w-[356px]',
                error: 'border-l-[3px] border-l-error',
                success: 'border-l-[3px] border-l-success',
                warning: 'border-l-[3px] border-l-warning',
                info: 'border-l-[3px] border-l-info',
              },
            }}
          />
          {/* Assertive live region for error toasts (WCAG 4.1.3) */}
          <ToastAnnouncer />
        </AuthProvider>
      </BrowserRouter>
      {vercelAnalyticsEnabled && (
        <Suspense>
          <Analytics />
          <SpeedInsights />
        </Suspense>
      )}
    </Sentry.ErrorBoundary>
  </React.StrictMode>,
);
