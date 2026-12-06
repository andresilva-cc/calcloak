import * as DialogPrimitive from '@radix-ui/react-dialog';
import * as VisuallyHidden from '@radix-ui/react-visually-hidden';
import { LogOut, Menu, Settings, X } from 'lucide-react';
import type React from 'react';
import { useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { api } from '../api.js';
import { useAuth } from '../AuthContext.js';
import { cn } from '../lib/utils.js';
import { Avatar } from './ui/avatar.js';
import { CalcloakLogo } from './CalcloakLogo.js';
import { NotificationBell } from './NotificationBell.js';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from './ui/dropdown-menu.js';

interface AppHeaderProps {
  wizardMode?: boolean;
}

interface NavItemProps {
  to: string;
  children: React.ReactNode;
  onClick?: () => void;
  mobile?: boolean;
}

function NavItem({ to, children, onClick, mobile = false }: NavItemProps): React.ReactElement {
  const location = useLocation();
  const isActive = location.pathname.startsWith(to);

  if (mobile) {
    return (
      <Link
        to={to}
        onClick={onClick}
        className={`flex items-center px-6 py-3 text-base font-medium transition-colors border-l-2 ${
          isActive
            ? 'text-accent bg-accent-subtle border-accent'
            : 'text-secondary hover:text-primary hover:bg-surface-hover border-transparent'
        }`}
      >
        {children}
      </Link>
    );
  }

  return (
    <Link
      to={to}
      onClick={onClick}
      className={`rounded-md py-2 px-3 text-sm font-medium transition-colors ${
        isActive
          ? 'text-accent bg-accent-subtle'
          : 'text-secondary hover:text-primary hover:bg-surface-hover'
      }`}
    >
      {children}
    </Link>
  );
}

export function AppHeader({ wizardMode = false }: AppHeaderProps): React.ReactElement {
  const { t } = useTranslation();
  const { logout, userEmail, isAdmin } = useAuth();
  const navigate = useNavigate();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  async function handleSignOut(): Promise<void> {
    try {
      await api.post('/auth/logout');
    }
    catch {
      // Proceed with client-side logout even if the API call fails
    }
    logout();
    void navigate('/login');
  }

  return (
    <header
      className="sticky top-0 z-40 flex h-14 items-center border-b border-subtle bg-overlay backdrop-blur-[12px] px-6 sm:px-8"
    >
      {!wizardMode && (
        <DialogPrimitive.Root open={mobileMenuOpen} onOpenChange={setMobileMenuOpen}>
          <DialogPrimitive.Trigger
            type="button"
            className={cn(
              'mr-3 flex cursor-pointer md:hidden items-center justify-center rounded-md p-2',
              'text-secondary hover:bg-surface-hover hover:text-primary',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring',
            )}
            aria-label={mobileMenuOpen ? t('nav.mobile_close_aria') : t('nav.mobile_open_aria')}
          >
            {mobileMenuOpen
              ? <X className="h-5 w-5" aria-hidden="true" />
              : <Menu className="h-5 w-5" aria-hidden="true" />}
          </DialogPrimitive.Trigger>

          <DialogPrimitive.Portal>
            {/* Overlay — marks background as aria-hidden via Radix inert */}
            <DialogPrimitive.Overlay
              className="fixed inset-0 z-50 bg-overlay backdrop-blur-sm"
            />
            {/* Slide-out panel */}
            <DialogPrimitive.Content
              aria-label={t('nav.mobile_nav_aria')}
              className={cn(
                'fixed top-0 left-0 z-50 flex h-screen w-[280px] flex-col',
                'bg-surface border-r border-subtle shadow-lg',
                'focus:outline-none',
              )}
            >
              <VisuallyHidden.Root>
                <DialogPrimitive.Title>{t('nav.mobile_nav_aria')}</DialogPrimitive.Title>
                <DialogPrimitive.Description aria-hidden="true" />
              </VisuallyHidden.Root>
              {/* Panel header */}
              <div className="flex items-center justify-between px-6 py-4 border-b border-subtle">
                <CalcloakLogo variant="horizontal" markSize={20} />
                <DialogPrimitive.Close
                  type="button"
                  className="flex cursor-pointer items-center justify-center rounded-md p-2 text-secondary hover:bg-surface-hover hover:text-primary"
                  aria-label={t('nav.mobile_close_aria')}
                >
                  <X className="h-5 w-5" aria-hidden="true" />
                </DialogPrimitive.Close>
              </div>

              {/* Nav links */}
              <nav
                className="flex-1 py-2"
                aria-label={t('nav.mobile_nav_aria')}
              >
                <NavItem to="/dashboard" mobile onClick={() => { setMobileMenuOpen(false); }}>
                  {t('nav.dashboard')}
                </NavItem>
                <NavItem to="/accounts" mobile onClick={() => { setMobileMenuOpen(false); }}>
                  {t('nav.accounts')}
                </NavItem>
                <NavItem to="/mappings" mobile onClick={() => { setMobileMenuOpen(false); }}>
                  {t('nav.mappings')}
                </NavItem>
                {isAdmin && (
                  <NavItem to="/admin" mobile onClick={() => { setMobileMenuOpen(false); }}>
                    {t('nav.admin')}
                  </NavItem>
                )}
              </nav>

              {/* Panel footer: user info + logout */}
              <div className="border-t border-subtle px-6 py-4">
                <div className="mb-3 flex items-center gap-3">
                  <Avatar name={userEmail ?? undefined} size="sm" />
                  <span className="truncate text-sm text-secondary">{userEmail}</span>
                </div>
                <button
                  type="button"
                  className={cn(
                    'flex w-full cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-sm font-medium',
                    'text-error hover:bg-surface-hover',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring',
                  )}
                  onClick={() => {
                    setMobileMenuOpen(false);
                    void handleSignOut();
                  }}
                >
                  <LogOut className="h-4 w-4" aria-hidden="true" />
                  {t('nav.logout')}
                </button>
              </div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
      )}

      <div className="flex flex-1 items-center gap-8">
        <CalcloakLogo variant="horizontal" markSize={24} />

        {!wizardMode && (
          <nav
            className="hidden md:flex items-center gap-1 h-14"
            aria-label={t('nav.main_nav_aria')}
          >
            <NavItem to="/dashboard">{t('nav.dashboard')}</NavItem>
            <NavItem to="/accounts">{t('nav.accounts')}</NavItem>
            <NavItem to="/mappings">{t('nav.mappings')}</NavItem>
            {isAdmin && (
              <NavItem to="/admin">{t('nav.admin')}</NavItem>
            )}
          </nav>
        )}
      </div>

      <div className="flex items-center gap-3">
        {!wizardMode && (
          <NotificationBell onNavigate={(url) => { void navigate(url); }} />
        )}

        <DropdownMenu>
          <DropdownMenuTrigger
            className="cursor-pointer rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 ring-offset-canvas"
            aria-label={t('nav.user_menu_aria')}
          >
            <Avatar name={userEmail ?? undefined} size="default" />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            className="min-w-[180px] bg-surface border border-emphasis rounded-lg shadow-md p-1"
          >
            <DropdownMenuItem asChild>
              <Link to="/settings" className="flex items-center gap-2">
                <Settings className="h-4 w-4" aria-hidden="true" />
                {t('nav.settings')}
              </Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              onClick={() => { void handleSignOut(); }}
              className="flex items-center gap-2 text-error"
            >
              <LogOut className="h-4 w-4" aria-hidden="true" />
              {t('nav.logout')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </header>
  );
}
