'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { cn } from '@calcloak/ui/utils';

/** Header link; "Docs" stays marked on every /docs page. */
export function MainNavLink({ href, className, activeClassName, onClick, children }: {
  href: string;
  className: string;
  activeClassName: string;
  onClick?: () => void;
  children: React.ReactNode;
}) {
  const pathname = usePathname() ?? '';
  const active = href.startsWith('/docs') && pathname.startsWith('/docs');
  const exact = active && pathname.replace(/\/$/, '') === href.replace(/\/$/, '');
  return (
    <Link
      href={href}
      onClick={onClick}
      aria-current={exact ? 'page' : active ? 'true' : undefined}
      className={cn(className, active && activeClassName)}
    >
      {children}
    </Link>
  );
}
