import Link from 'next/link';

import { Button } from '@calcloak/ui/button';

import { GitHubIcon } from '@/components/github-icon';
import { INLINE_LINK } from '@/components/inline-link';
import { GITHUB_URL, LICENSE_URL } from '@/lib/site';

import { HomeSection } from './home-section';
import { SectionHeading } from './section-heading';

export function OpenSource() {
  return (
    <HomeSection id="open-source" labelledBy="open-source-heading" band className="overflow-hidden text-center">
      <div aria-hidden="true" className="pointer-events-none absolute left-1/2 top-1/2 h-[500px] w-[800px] -translate-x-1/2 -translate-y-1/2" style={{ background: 'var(--glow-cta)' }} />
      <div className="relative z-[1] mx-auto max-w-[560px]">
        <SectionHeading
          id="open-source-heading"
          overline="Open source"
          title="Read it. Run it. Fix it."
          size="lg"
          className="mb-8 md:mb-8"
          description={(
            <>
              Calcloak is free software under the
              {' '}
              <a href={LICENSE_URL} target="_blank" rel="noopener noreferrer" className={`${INLINE_LINK} whitespace-nowrap`}>GNU AGPL-3.0</a>
              . Run your own instance, audit what touches your calendars, and send fixes upstream.
            </>
          )}
        />
        <div className="flex flex-col justify-center gap-3 sm:flex-row">
          <Button variant="gradient-cta" size="lg" asChild>
            <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
              <GitHubIcon className="size-4" />
              View on GitHub
            </a>
          </Button>
          <Button size="lg" asChild>
            <Link href="/docs/">Read the docs</Link>
          </Button>
        </div>
      </div>
    </HomeSection>
  );
}
