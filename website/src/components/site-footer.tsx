import Link from 'next/link';

import { CalcloakLogo } from '@calcloak/ui/calcloak-logo';

import { DOC_SOURCES } from '@/lib/doc-sources';
import { GITHUB_URL, LICENSE_NAME, LICENSE_URL } from '@/lib/site';

import { INLINE_LINK } from './inline-link';

const linkClass = 'text-sm text-secondary no-underline transition-colors hover:text-primary';
const headClass = 'mb-2 font-heading text-xs font-semibold uppercase tracking-overline text-secondary';

export function SiteFooter() {
  return (
    <footer className="border-t border-subtle">
      <div className="mx-auto max-w-[1200px] px-6 py-10">
        <div className="flex flex-col gap-8 md:flex-row md:items-start md:justify-between">
          <div className="max-w-xs">
            <CalcloakLogo markSize={20} asChild>
              <Link href="/" aria-label="Calcloak home" />
            </CalcloakLogo>
            <p className="mt-3 text-sm leading-relaxed text-secondary">
              Personal calendars as busy blocks in your work calendar. Open source under
              {' '}
              <a href={LICENSE_URL} target="_blank" rel="noopener noreferrer" className={INLINE_LINK}>{LICENSE_NAME}</a>
              .
            </p>
          </div>
          <nav aria-label="Footer" className="grid grid-cols-2 gap-x-12 gap-y-2 sm:flex sm:gap-12">
            <div>
              <p className={headClass}>Docs</p>
              <ul className="space-y-2">
                <li><Link href="/docs/" className={linkClass}>Overview</Link></li>
                {DOC_SOURCES.map(doc => (
                  <li key={doc.slug}><Link href={`/docs/${doc.slug}/`} className={linkClass}>{doc.navTitle}</Link></li>
                ))}
              </ul>
            </div>
            <div>
              <p className={headClass}>Project</p>
              <ul className="space-y-2">
                <li><a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className={linkClass}>GitHub</a></li>
                <li><a href={`${GITHUB_URL}/issues`} target="_blank" rel="noopener noreferrer" className={linkClass}>Issues</a></li>
                <li><a href={LICENSE_URL} target="_blank" rel="noopener noreferrer" className={linkClass}>License</a></li>
              </ul>
            </div>
          </nav>
        </div>
        <p className="mt-8 border-t border-subtle pt-6 text-xs text-muted">
          Calcloak is not affiliated with Google or Microsoft. Trademarks belong to their owners.
        </p>
      </div>
    </footer>
  );
}
