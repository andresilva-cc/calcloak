import * as Sentry from '@sentry/react';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import i18n from 'i18next';

import { setAuthRef } from './api.js';
import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, SUPPORTED_LOCALES } from './i18n/config.js';
import type { SupportedLocale } from './i18n/config.js';

export const SESSION_FLAG_KEY = 'calcloak.hasSession';

interface AuthContextValue {
  token: string | null;
  isAuthenticated: boolean;
  userEmail: string | null;
  status: string | null;
  isPending: boolean;
  role: string | null;
  isAdmin: boolean;
  login: (token: string) => void;
  logout: () => void;
  refetchMe: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

interface AuthProviderProps {
  children: React.ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps): React.ReactElement {
  const [token, setToken] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [userEmail, setUserEmail] = useState<string | null>(null);
  const [userStatus, setUserStatus] = useState<string | null>(null);
  const [userRole, setUserRole] = useState<string | null>(null);
  const tokenRef = useRef<string | null>(null);

  const login = useCallback((newToken: string): void => {
    tokenRef.current = newToken;
    setToken(newToken);
    localStorage.setItem(SESSION_FLAG_KEY, '1');
  }, []);

  const logout = useCallback((): void => {
    tokenRef.current = null;
    setToken(null);
    setUserEmail(null);
    setUserStatus(null);
    setUserRole(null);
    localStorage.removeItem(SESSION_FLAG_KEY);
    Sentry.setUser(null);
  }, []);

  // Apply a locale and update the <html lang> attribute.
  const applyLocale = useCallback((locale: string): void => {
    const resolved: SupportedLocale
      = (SUPPORTED_LOCALES as readonly string[]).includes(locale)
        ? (locale as SupportedLocale)
        : DEFAULT_LOCALE;
    i18n.changeLanguage(resolved).then(() => {
      document.documentElement.lang = resolved;
    }).catch(() => {
      // Non-critical — fallback to current language
    });
  }, []);

  // Attempt a silent re-authentication via the refresh cookie on mount.
  useEffect(() => {
    const apiBase: string = import.meta.env.VITE_API_BASE_URL as string;
    if (!apiBase) {
      throw new Error('VITE_API_BASE_URL is not set');
    }

    // Apply cached locale immediately while the profile fetch is in-flight.
    const cachedLocale = localStorage.getItem(LOCALE_STORAGE_KEY);
    if (cachedLocale !== null) {
      applyLocale(cachedLocale);
    }

    // Skip the refresh call when there is no prior session — avoids a visible
    // 401 in the console for first-time visitors.
    if (localStorage.getItem(SESSION_FLAG_KEY) === null) {
      setLoading(false);
      return;
    }

    fetch(`${apiBase}/v1/auth/refresh`, {
      method: 'POST',
      credentials: 'include',
    })
      .then((res) => {
        if (res.ok) {
          return res.json() as Promise<{ accessToken: string }>;
        }
        // Refresh token expired or revoked — clear the session flag so future
        // visits skip the refresh call entirely.
        localStorage.removeItem(SESSION_FLAG_KEY);
        return null;
      })
      .then((data) => {
        if (data?.accessToken) {
          login(data.accessToken);
        }
      })
      .catch(() => {
        // Silent refresh failed — leave token as null
      })
      .finally(() => {
        setLoading(false);
      });
  }, [applyLocale, login]);

  // Fetch user profile and update email + status state.
  const fetchMe = useCallback(async (): Promise<void> => {
    const currentToken = tokenRef.current;
    if (!currentToken) {
      return;
    }
    const apiBase: string = import.meta.env.VITE_API_BASE_URL as string;
    try {
      const res = await fetch(`${apiBase}/v1/users/me`, {
        headers: { Authorization: `Bearer ${currentToken}` },
      });
      if (!res.ok) {
        return;
      }
      const user = await res.json() as { id: string; locale: string | null; email: string; status: string; role: string };
      const locale = user.locale ?? DEFAULT_LOCALE;
      localStorage.setItem(LOCALE_STORAGE_KEY, locale);
      applyLocale(locale);
      setUserEmail(user.email);
      setUserStatus(user.status);
      setUserRole(user.role);
      Sentry.setUser({ id: user.id });
    }
    catch {
      // Non-critical — keep cached locale and status
    }
  }, [applyLocale]);

  // Wire the module-level auth ref so api.ts can read the current token
  // and trigger login/logout without prop-drilling.
  useEffect(() => {
    setAuthRef({
      getToken: () => tokenRef.current,
      login,
      logout,
      refetchMe: fetchMe,
    });
  }, [login, logout, fetchMe]);

  // Fetch user profile whenever a token is acquired (login or silent refresh).
  useEffect(() => {
    if (!token) {
      return;
    }
    void fetchMe();
  }, [token, fetchMe]);

  const contextValue = useMemo<AuthContextValue>(
    () => ({
      token,
      isAuthenticated: token !== null,
      userEmail,
      status: userStatus,
      isPending: userStatus === 'pending_invite',
      role: userRole,
      isAdmin: userRole === 'admin',
      login,
      logout,
      refetchMe: fetchMe,
    }),
    [token, userEmail, userStatus, userRole, login, logout, fetchMe],
  );

  if (loading) {
    return (
      <div className="min-h-screen bg-canvas">
        <div className="h-14 border-b border-subtle bg-overlay" aria-hidden="true" />
        <div className="mx-auto max-w-2xl animate-pulse px-4 pt-8">
          <div className="mb-6 h-7 w-32 rounded bg-surface-hover" />
          <div className="space-y-4">
            <div className="h-10 w-full rounded bg-surface-hover" />
            <div className="h-10 w-full rounded bg-surface-hover" />
            <div className="h-10 w-3/4 rounded bg-surface-hover" />
          </div>
        </div>
      </div>
    );
  }

  return (
    <AuthContext.Provider value={contextValue}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used within AuthProvider');
  }
  return ctx;
}
