import type React from 'react';
import { useTranslation } from 'react-i18next';

import { getPrivacyUrl, getSupportMailto, getTermsUrl } from '../lib/support.js';

const linkClass = 'text-xs text-secondary no-underline transition-colors duration-150 hover:text-primary';

export function AppFooter(): React.ReactElement {
  const { t } = useTranslation();
  const termsUrl = getTermsUrl();
  const privacyUrl = getPrivacyUrl();
  const supportMailto = getSupportMailto();
  return (
    <footer className="border-t border-subtle p-6">
      <div className="max-w-[1200px] mx-auto flex flex-col md:flex-row justify-between items-center gap-3">
        <span className="text-xs text-secondary">
          {t('landing.footer.product')}
        </span>
        <div className="flex gap-5">
          {termsUrl !== null && (
            <a href={termsUrl} className={linkClass}>
              {t('landing.footer.terms')}
            </a>
          )}
          {privacyUrl !== null && (
            <a href={privacyUrl} className={linkClass}>
              {t('landing.footer.privacy')}
            </a>
          )}
          {supportMailto !== null && (
            <a href={supportMailto} className={linkClass}>
              {t('landing.footer.contact')}
            </a>
          )}
        </div>
      </div>
    </footer>
  );
}
