import { ChevronRight, Pencil } from 'lucide-react';
import type { Metadata } from 'next';
import Link from 'next/link';
import { notFound } from 'next/navigation';

import { cn } from '@calcloak/ui/utils';

import { DocToc } from '@/components/doc-toc';
import { DOC_TITLE } from '@/components/inline-link';
import { RenderedHast } from '@/components/rendered-hast';
import { DOCS_NAV } from '@/lib/doc-sources';
import { DOC_SOURCES, getDoc } from '@/lib/docs';
import { githubBlobUrl, OG_IMAGE, SITE_NAME } from '@/lib/site';

interface Props {
  params: Promise<{ slug: string }>;
}

export const dynamicParams = false;

export function generateStaticParams() {
  return DOC_SOURCES.map(d => ({ slug: d.slug }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const doc = await getDoc((await params).slug);
  if (!doc) return {};
  const url = `/docs/${doc.slug}/`;
  return {
    title: doc.navTitle,
    description: doc.summary,
    alternates: { canonical: url },
    openGraph: { title: doc.title, description: doc.summary, url, type: 'article', siteName: SITE_NAME, images: [OG_IMAGE] },
    twitter: { card: 'summary_large_image', title: doc.title, description: doc.summary, images: [OG_IMAGE.url] },
  };
}

const PAGER_CARD = 'gradient-border-hover flex flex-col rounded-xl bg-surface p-5 no-underline transition-colors hover:bg-surface-hover';

function Pager({ slug }: { slug: string }) {
  const i = DOCS_NAV.findIndex(item => item.href === `/docs/${slug}/`);
  const prev = i > 0 ? DOCS_NAV[i - 1] : undefined;
  const next = DOCS_NAV[i + 1];
  if (!prev && !next) return null;
  return (
    <nav aria-label="Docs pages" className="mt-16 grid gap-4 border-t border-subtle pt-8 sm:grid-cols-2">
      {prev && (
        <Link href={prev.href} className={PAGER_CARD}>
          <span className="text-xs text-muted">Previous</span>
          <span className="mt-1 font-heading text-base font-semibold tracking-[-0.01em] text-primary">{prev.label}</span>
        </Link>
      )}
      {next && (
        <Link href={next.href} className={cn(PAGER_CARD, 'sm:col-start-2 sm:text-right')}>
          <span className="text-xs text-muted">Next</span>
          <span className="mt-1 font-heading text-base font-semibold tracking-[-0.01em] text-primary">{next.label}</span>
        </Link>
      )}
    </nav>
  );
}

export default async function DocPage({ params }: Props) {
  const doc = await getDoc((await params).slug);
  if (!doc) notFound();

  return (
    <div className="grid gap-10 xl:grid-cols-[minmax(0,1fr)_220px]">
      <article className="min-w-0 max-w-[760px]" aria-labelledby="doc-title">
        <h1 id="doc-title" className={`mb-4 ${DOC_TITLE}`}>
          {doc.title}
        </h1>
        <p className="mb-8">
          <a href={githubBlobUrl(doc.file)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 text-xs text-secondary no-underline hover:text-primary">
            <Pencil className="size-3" aria-hidden="true" />
            Edit
            {' '}
            <code className="font-mono">{doc.file}</code>
            {' '}
            on GitHub
          </a>
        </p>
        {doc.toc.length > 0 && (
          <details className="group mb-8 rounded-lg border border-subtle bg-surface xl:hidden">
            <summary className="flex h-11 cursor-pointer list-none items-center gap-2 rounded-lg px-4 text-sm font-medium text-primary hover:bg-surface-hover focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus-ring [&::-webkit-details-marker]:hidden">
              <ChevronRight className="size-3.5 text-secondary transition-transform duration-150 group-open:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
              On this page
            </summary>
            <nav aria-label="On this page" className="border-t border-subtle px-4 py-3">
              <DocToc entries={doc.toc} track={false} />
            </nav>
          </details>
        )}
        <div className="prose-docs">
          <RenderedHast tree={doc.tree} />
        </div>
        <Pager slug={doc.slug} />
      </article>
      {doc.toc.length > 0 && (
        <aside className="hidden xl:block">
          <nav aria-labelledby="toc-heading" className="sticky top-24 max-h-[calc(100dvh-7rem)] overflow-y-auto">
            <p id="toc-heading" className="mb-3 font-heading text-xs font-semibold uppercase tracking-overline text-secondary">On this page</p>
            <DocToc entries={doc.toc} track />
          </nav>
        </aside>
      )}
    </div>
  );
}
