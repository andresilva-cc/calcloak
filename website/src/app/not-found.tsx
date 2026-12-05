import type { Metadata } from 'next';
import Link from 'next/link';

import { Button } from '@calcloak/ui/button';

import { DOC_TITLE } from '@/components/inline-link';

export const metadata: Metadata = {
  title: 'Page not found',
  robots: { index: false },
};

export default function NotFound() {
  return (
    <section aria-labelledby="not-found-heading" className="mx-auto flex max-w-[560px] flex-col items-center px-6 py-32 text-center">
      <p className="gradient-text mb-3 font-heading text-xs font-semibold uppercase tracking-overline">404</p>
      <h1 id="not-found-heading" className={`mb-3 ${DOC_TITLE}`}>
        Page not found
      </h1>
      <p className="mb-8 text-sm-plus leading-[1.7] text-secondary">This page doesn’t exist or has moved.</p>
      <div className="flex flex-col gap-3 sm:flex-row">
        <Button variant="primary" asChild>
          <Link href="/">Go to the home page</Link>
        </Button>
        <Button asChild>
          <Link href="/docs/">Browse the docs</Link>
        </Button>
      </div>
    </section>
  );
}
