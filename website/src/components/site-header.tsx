import Link from 'next/link';

import { Button } from '@calcloak/ui/button';
import { CalcloakLogo } from '@calcloak/ui/calcloak-logo';

import { GITHUB_URL } from '@/lib/site';

import { GitHubIcon } from './github-icon';
import { MainNavLink } from './main-nav-link';
import { MobileNav } from './mobile-nav';
import { NAV_ITEMS } from './nav-items';

export function SiteHeader() {
  return (
    <header className="sticky top-0 z-40 border-b border-subtle bg-overlay backdrop-blur-md">
      <div className="relative mx-auto flex h-14 max-w-[1200px] items-center gap-6 px-6">
        <CalcloakLogo markSize={20} asChild>
          <Link href="/" aria-label="Calcloak home" />
        </CalcloakLogo>

        <nav aria-label="Main" className="ml-4 hidden md:block">
          <ul className="flex items-center gap-6">
            {NAV_ITEMS.map(item => (
              <li key={item.href}>
                <MainNavLink
                  href={item.href}
                  className="text-sm text-secondary no-underline transition-colors hover:text-primary"
                  activeClassName="text-primary underline decoration-accent decoration-2 underline-offset-[6px]"
                >
                  {item.label}
                </MainNavLink>
              </li>
            ))}
          </ul>
        </nav>

        <div className="ml-auto flex items-center gap-1">
          <Button variant="ghost" size="icon" asChild>
            <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" aria-label="Calcloak on GitHub" title="Calcloak on GitHub">
              <GitHubIcon className="size-[18px]" />
            </a>
          </Button>
          <MobileNav items={NAV_ITEMS} />
        </div>
      </div>
    </header>
  );
}
