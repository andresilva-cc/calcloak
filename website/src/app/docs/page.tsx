import { ArrowRight } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';

import { DOC_LINK, DOC_TITLE } from '@/components/inline-link';
import { DOC_SOURCES } from '@/lib/docs';
import { githubTreeUrl, OG_IMAGE, SITE_NAME } from '@/lib/site';

const DESCRIPTION = 'Self-host Calcloak and learn how its sync engine and privacy model work.';

export const metadata: Metadata = {
  title: 'Docs',
  description: DESCRIPTION,
  alternates: { canonical: '/docs/' },
  openGraph: { title: 'Calcloak docs', description: DESCRIPTION, url: '/docs/', type: 'website', siteName: SITE_NAME, images: [OG_IMAGE] },
  twitter: { card: 'summary_large_image', title: 'Calcloak docs', description: DESCRIPTION, images: [OG_IMAGE.url] },
};

export default function DocsIndexPage() {
  return (
    <div className="max-w-[760px]">
      <h1 className={`mb-4 ${DOC_TITLE}`}>Docs</h1>
      <p className="mb-10 text-pretty text-sm-plus leading-[1.7] text-secondary">
        How to run Calcloak yourself, and how it works under the hood.
      </p>
      <ul className="grid gap-4 sm:grid-cols-2">
        {DOC_SOURCES.map(doc => (
          <li key={doc.slug}>
            <Link
              href={`/docs/${doc.slug}/`}
              className="gradient-border-hover group flex h-full flex-col rounded-xl bg-surface p-6 no-underline transition-colors hover:bg-surface-hover md:p-8"
            >
              <h2 className="mb-2 font-heading text-base font-semibold tracking-[-0.01em] text-primary">{doc.navTitle}</h2>
              <p className="mb-4 text-pretty text-sm leading-[1.65] text-secondary">{doc.summary}</p>
              <span className="mt-auto inline-flex items-center gap-1.5 text-sm font-medium text-accent" aria-hidden="true">
                Read
                <ArrowRight className="size-3.5 transition-transform group-hover:translate-x-0.5" />
              </span>
            </Link>
          </li>
        ))}
      </ul>
      <p className="mt-10 max-w-[62ch] text-pretty text-sm leading-[1.65] text-secondary">
        The full design record, the scenario catalog, and runbooks for backup, restore, and rollback are in the
        {' '}
        <a href={githubTreeUrl('docs')} target="_blank" rel="noopener noreferrer" className={DOC_LINK}>docs folder on GitHub</a>
        .
      </p>
    </div>
  );
}
