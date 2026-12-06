import type React from 'react';
import { useTranslation } from 'react-i18next';

import { AppFooter } from '../AppFooter.js';
import { AppHeader } from '../AppHeader.js';
import { InviteBanner } from '../InviteBanner.js';
import { ReauthBanner } from '../ReauthBanner.js';

interface AuthenticatedLayoutProps {
  children: React.ReactNode;
}

export function AuthenticatedLayout({ children }: AuthenticatedLayoutProps): React.ReactElement {
  const { t } = useTranslation();

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:top-4 focus:left-4 focus:rounded-md focus:bg-accent focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-accent-foreground focus:ring-2 focus:ring-focus-ring focus:ring-offset-2 ring-offset-canvas"
      >
        {t('common.skip_to_main')}
      </a>
      <AppHeader />
      <InviteBanner />
      <ReauthBanner />
      <main id="main-content" className="flex-1 mx-auto max-w-2xl px-4 sm:px-6 pt-8 pb-16 w-full">
        {children}
      </main>
      <AppFooter />
    </div>
  );
}
