import { ArrowRight } from 'lucide-react';
import Link from 'next/link';

import { Button } from '@calcloak/ui/button';
import { cn } from '@calcloak/ui/utils';

import { GitHubIcon } from '@/components/github-icon';
import { GITHUB_URL } from '@/lib/site';

import { BUSY_FILL } from './busy-chip';

interface Row {
  time: string;
  label?: string;
}

function CalendarCard({ name, provider, rows, front = false, className }: { name: string; provider: string; rows: Row[]; front?: boolean; className?: string }) {
  return (
    <div className={cn('overflow-hidden rounded-xl border bg-surface shadow-lg', front ? 'border-emphasis' : 'border-subtle', className)}>
      <div className="flex items-baseline justify-between gap-3 border-b border-subtle px-3.5 py-2.5">
        <span className="text-xs font-medium text-primary">{name}</span>
        <span className="text-2xs text-muted">{provider}</span>
      </div>
      <div className="flex flex-col gap-1 p-2">
        {rows.map(row => (
          <div
            key={row.time}
            className={cn(
              'flex gap-2.5 rounded-md px-2.5 py-2',
              !row.label && 'text-xs text-muted',
              row.label && !front && 'border-l-2 border-accent bg-surface-hover text-[13px] text-secondary',
              row.label && front && cn(BUSY_FILL, 'text-[13px]'),
            )}
          >
            <span className={cn('min-w-11 font-mono text-[11px]', row.label && front ? 'opacity-75' : 'text-muted')}>{row.time}</span>
            <span className="truncate">{row.label ?? '—'}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function StackedCalendars() {
  return (
    <div aria-hidden="true" className="relative w-full max-w-[360px] select-none pb-40 sm:max-w-[480px] sm:pb-44">
      <div className="pointer-events-none absolute inset-0" style={{ background: 'var(--glow-diagram)' }} />
      <CalendarCard
        name="Personal"
        provider="Google"
        className="relative z-[1] w-4/5"
        rows={[{ time: '09:00', label: 'Dentist appointment' }, { time: '10:00' }, { time: '12:00', label: 'Lunch with Sarah' }, { time: '14:00' }]}
      />
      <CalendarCard
        front
        name="Work"
        provider="Microsoft 365"
        className="absolute bottom-0 right-0 z-[2] w-4/5"
        rows={[{ time: '09:00', label: 'Busy' }, { time: '10:00' }, { time: '12:00', label: 'Busy' }, { time: '14:00' }]}
      />
    </div>
  );
}

export function Hero() {
  return (
    <section aria-labelledby="hero-heading" className="relative pb-16 pt-16 sm:pb-24 sm:pt-24">
      <div className="mx-auto grid max-w-[1200px] items-center gap-14 px-6 lg:grid-cols-[minmax(0,520px)_1fr] lg:gap-16">
        <div>
          <p className="mb-7 inline-flex items-center gap-2 rounded-full border border-accent/20 bg-accent-subtle px-3.5 py-[5px] text-xs font-medium tracking-[0.02em] text-accent">
            <span className="inline-block size-1.5 rounded-full bg-accent" aria-hidden="true" />
            Open source and self-hosted
          </p>
          <h1 id="hero-heading" className="mb-5 font-heading text-[clamp(38px,6vw,58px)] font-bold leading-[1.05] tracking-[-0.035em] text-primary">
            Your calendar.
            <br />
            Your
            {' '}
            <em className="gradient-text not-italic">privacy</em>
            .
          </h1>
          <p className="mb-9 max-w-[460px] text-pretty text-base leading-[1.7] text-secondary">
            Calcloak copies your personal calendars into your work calendar as busy blocks.
            Colleagues see you’re unavailable. They never see why.
          </p>
          <div className="flex flex-col gap-3 sm:flex-row">
            <Button variant="gradient-cta" size="lg" asChild>
              <Link href="/docs/self-hosting/">
                Self-host Calcloak
                <ArrowRight className="size-4" aria-hidden="true" />
              </Link>
            </Button>
            <Button size="lg" asChild>
              <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer">
                <GitHubIcon className="size-4" />
                View on GitHub
              </a>
            </Button>
          </div>
          <p className="mt-5 text-xs text-muted">Google Calendar, Outlook.com, and Microsoft 365</p>
        </div>
        <div className="flex justify-start lg:justify-center">
          <StackedCalendars />
        </div>
      </div>
    </section>
  );
}
