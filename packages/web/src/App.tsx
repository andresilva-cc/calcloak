import type React from 'react';
import { lazy, Suspense, useEffect } from 'react';
import { Navigate, Route, Routes, useLocation } from 'react-router-dom';

import { useAuth } from './AuthContext.js';
import { Spinner } from './components/ui/spinner.js';
import { CHUNK_RELOAD_KEY } from './lib/chunkReload.js';

// --- Auth group (lean: no wizard, no dashboard) ---
const MagicLinkPage = lazy(() => import('./pages/MagicLinkPage.js').then(m => ({ default: m.MagicLinkPage })));
const AuthCallbackPage = lazy(() => import('./pages/AuthCallbackPage.js').then(m => ({ default: m.AuthCallbackPage })));

// --- Authenticated app ---
const DashboardPage = lazy(() => import('./pages/DashboardPage.js').then(m => ({ default: m.DashboardPage })));
const AccountsPage = lazy(() => import('./pages/AccountsPage.js').then(m => ({ default: m.AccountsPage })));
const MappingsPage = lazy(() => import('./pages/MappingsPage.js').then(m => ({ default: m.MappingsPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage.js').then(m => ({ default: m.SettingsPage })));
const AdminPendingPage = lazy(() => import('./pages/AdminPendingPage.js').then(m => ({ default: m.AdminPendingPage })));
const NotFoundPage = lazy(() => import('./pages/NotFoundPage.js').then(m => ({ default: m.NotFoundPage })));

// --- Setup wizard ---
const SetupRedirectPage = lazy(() => import('./pages/SetupRedirectPage.js').then(m => ({ default: m.SetupRedirectPage })));
const SetupAccountsPage = lazy(() => import('./pages/SetupAccountsPage.js').then(m => ({ default: m.SetupAccountsPage })));
const SetupCalendarsPage = lazy(() => import('./pages/SetupCalendarsPage.js').then(m => ({ default: m.SetupCalendarsPage })));
const SetupWizardMappingsPage = lazy(() => import('./pages/SetupWizardMappingsPage.js').then(m => ({ default: m.SetupWizardMappingsPage })));
const SetupConfirmPage = lazy(() => import('./pages/SetupConfirmPage.js').then(m => ({ default: m.SetupConfirmPage })));

function PageFallback(): React.ReactElement {
  return (
    <div className="flex min-h-screen items-center justify-center bg-canvas">
      <Spinner size="lg" />
    </div>
  );
}

function ScrollToTop(): null {
  const { pathname, hash } = useLocation();
  useEffect(() => {
    if (hash !== '') return;
    window.scrollTo(0, 0);
  }, [pathname, hash]);
  return null;
}

interface ProtectedRouteProps {
  children: React.ReactElement;
}

function ProtectedRoute({ children }: ProtectedRouteProps): React.ReactElement {
  const { isAuthenticated } = useAuth();
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  return children;
}

function PublicOnlyRoute({ children }: ProtectedRouteProps): React.ReactElement {
  const { isAuthenticated } = useAuth();
  if (isAuthenticated) {
    return <Navigate to="/dashboard" replace />;
  }
  return children;
}

function AdminRoute({ children }: ProtectedRouteProps): React.ReactElement {
  const { isAuthenticated, isAdmin } = useAuth();
  if (!isAuthenticated) {
    return <Navigate to="/login" replace />;
  }
  if (!isAdmin) {
    return <Navigate to="/dashboard" replace />;
  }
  return children;
}

// The public project site lives in website/; the app root goes straight to the app.
function RootRoute(): React.ReactElement {
  const { isAuthenticated } = useAuth();
  return <Navigate to={isAuthenticated ? '/dashboard' : '/login'} replace />;
}

export function App(): React.ReactElement {
  // Clear the chunk-reload guard after 15 s of stable rendering so a future
  // independent chunk error is treated as a fresh first-occurrence (drop + reload).
  // Cancelled via clearTimeout if the ErrorBoundary fires and unmounts App.
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        sessionStorage.removeItem(CHUNK_RELOAD_KEY);
      }
      catch {}
    }, 15000);
    return () => {
      clearTimeout(t);
    };
  }, []);

  return (
    <>
      <ScrollToTop />
      <Suspense fallback={<PageFallback />}>
        <Routes>
          <Route path="/" element={<RootRoute />} />

          {/* Public auth routes */}
          <Route
            path="/login"
            element={(
              <PublicOnlyRoute>
                <MagicLinkPage />
              </PublicOnlyRoute>
            )}
          />
          <Route
            path="/auth/callback"
            element={(
              <PublicOnlyRoute>
                <AuthCallbackPage />
              </PublicOnlyRoute>
            )}
          />

          {/* Setup wizard */}
          <Route
            path="/setup"
            element={(
              <ProtectedRoute>
                <SetupRedirectPage />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/setup/accounts"
            element={(
              <ProtectedRoute>
                <SetupAccountsPage />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/setup/calendars"
            element={(
              <ProtectedRoute>
                <SetupCalendarsPage />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/setup/mappings"
            element={(
              <ProtectedRoute>
                <SetupWizardMappingsPage />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/setup/confirm"
            element={(
              <ProtectedRoute>
                <SetupConfirmPage />
              </ProtectedRoute>
            )}
          />

          {/* Authenticated pages */}
          <Route
            path="/dashboard"
            element={(
              <ProtectedRoute>
                <DashboardPage />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/accounts"
            element={(
              <ProtectedRoute>
                <AccountsPage />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/mappings"
            element={(
              <ProtectedRoute>
                <MappingsPage />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/settings"
            element={(
              <ProtectedRoute>
                <Navigate to="/settings/profile" replace />
              </ProtectedRoute>
            )}
          />
          <Route
            path="/settings/:tab"
            element={(
              <ProtectedRoute>
                <SettingsPage />
              </ProtectedRoute>
            )}
          />

          {/* Admin pages */}
          <Route
            path="/admin"
            element={(
              <AdminRoute>
                <AdminPendingPage />
              </AdminRoute>
            )}
          />

          {/* Legacy profile route */}
          <Route
            path="/profile"
            element={(
              <ProtectedRoute>
                <Navigate to="/settings/profile" replace />
              </ProtectedRoute>
            )}
          />

          {/* 404 catch-all */}
          <Route path="*" element={<NotFoundPage />} />
        </Routes>
      </Suspense>
    </>
  );
}
