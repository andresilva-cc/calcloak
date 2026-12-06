import type React from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';

import { CalcloakLogo } from './CalcloakLogo.js';
import { LocaleSelector } from './LocaleSelector.js';
import { Button } from './ui/button.js';

interface PublicHeaderProps {
  /** Optional nav links rendered between logo and right-side controls (hidden below md) */
  navLinks?: React.ReactNode;
  /** Whether to show the "Sign in" button (default true) */
  showSignIn?: boolean;
}

export function PublicHeader({ navLinks, showSignIn = true }: PublicHeaderProps): React.ReactElement {
  const { t } = useTranslation();
  return (
    <header className="sticky top-0 z-50 h-14 border-b border-subtle bg-overlay backdrop-blur-[14px]">
      <div className="flex h-full items-center justify-between px-4 sm:px-6">
        <CalcloakLogo variant="horizontal" markSize={20} />

        <div className="flex items-center gap-6">
          {navLinks != null && (
            <nav className="hidden items-center gap-6 md:flex">
              {navLinks}
            </nav>
          )}
          <LocaleSelector iconOnly />
          {showSignIn && (
            <Button asChild variant="default">
              <Link to="/login">
                {t('landing.header.sign_in')}
              </Link>
            </Button>
          )}
        </div>
      </div>
    </header>
  );
}
