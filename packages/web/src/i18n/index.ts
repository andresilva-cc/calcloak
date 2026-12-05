import i18n from 'i18next';
import resourcesToBackend from 'i18next-resources-to-backend';
import { initReactI18next } from 'react-i18next';

import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from './config.js';

void i18n
  .use(
    resourcesToBackend(
      // Only the 'translation' namespace is used; _namespace is ignored.
      (language: string, _namespace: string) =>
        import(`../locales/${language}.json`),
    ),
  )
  .use(initReactI18next)
  .init({
    lng: DEFAULT_LOCALE,
    fallbackLng: DEFAULT_LOCALE,
    supportedLngs: [...SUPPORTED_LOCALES],
    ns: ['translation'],
    defaultNS: 'translation',
    interpolation: { escapeValue: false },
    debug: false,
  });

export default i18n;
