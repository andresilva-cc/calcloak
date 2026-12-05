import i18n from 'i18next';
import { useEffect } from 'react';

import { DEFAULT_LOCALE, LOCALE_STORAGE_KEY, SUPPORTED_LOCALES } from '../i18n/config.js';
import type { SupportedLocale } from '../i18n/config.js';

function resolveLocaleFromBrowser(browserLocale: string): SupportedLocale {
  const exact = SUPPORTED_LOCALES.find(l => l === browserLocale);
  if (exact !== undefined) {
    return exact;
  }
  const prefix = browserLocale.split('-')[0] ?? '';
  const prefixMatch = SUPPORTED_LOCALES.find(l => l.startsWith(prefix));
  if (prefixMatch !== undefined) {
    return prefixMatch;
  }
  return DEFAULT_LOCALE;
}

export function useBrowserLocale(): void {
  useEffect(() => {
    let storedLocale: SupportedLocale | null = null;
    try {
      const stored = localStorage.getItem(LOCALE_STORAGE_KEY);
      if (stored !== null && (SUPPORTED_LOCALES as readonly string[]).includes(stored)) {
        storedLocale = stored as SupportedLocale;
      }
    }
    catch {
      // Private browsing or storage access denied — fall through to browser detection
    }

    const locale = storedLocale ?? resolveLocaleFromBrowser(navigator.language);
    i18n.changeLanguage(locale).then(() => {
      document.documentElement.lang = locale;
    }).catch(() => {
      // Non-critical — keep current language
    });
  }, []);
}
