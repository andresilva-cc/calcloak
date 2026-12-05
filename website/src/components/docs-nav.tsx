'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

import { cn } from '@calcloak/ui/utils';

export function DocsNav({ items }: { items: readonly { href: string; label: string }[] }) {
  const pathname = usePathname();
  return (
    <nav aria-label="Docs">
      <p className="mb-3 font-heading text-xs font-semibold uppercase tracking-overline text-secondary">Docs</p>
      <ul className="flex flex-wrap gap-1 lg:flex-col">
        {items.map((item) => {
          const active = pathname === item.href || pathname === item.href.replace(/\/$/, '');
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                aria-current={active ? 'page' : undefined}
                className={cn(
                  'block rounded-md px-3 py-2 text-sm no-underline transition-colors',
                  active ? 'bg-accent-subtle font-medium text-accent' : 'text-secondary hover:bg-surface-hover hover:text-primary',
                )}
              >
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
