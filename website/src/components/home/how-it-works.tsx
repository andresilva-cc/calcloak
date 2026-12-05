import { ArrowRight, Plus } from 'lucide-react';

import { cn } from '@calcloak/ui/utils';

import { BUSY_FILL } from './busy-chip';
import { HomeSection } from './home-section';
import { SectionHeading } from './section-heading';
import { SectionLink } from './section-link';

const PANEL = 'm-2 flex min-h-[160px] flex-col justify-center gap-2 rounded-lg border border-subtle bg-canvas p-4 lg:h-[184px]';

function AccountsPicture() {
  const accounts = [
    { initial: 'G', provider: 'Google', email: 'you@example.com' },
    { initial: 'M', provider: 'Microsoft', email: 'you@company.example' },
  ];
  return (
    <div className={PANEL} aria-hidden="true">
      {accounts.map(a => (
        <div key={a.provider} className="flex items-center gap-3 rounded-md bg-surface px-3 py-2">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-hover text-2xs font-medium text-secondary">{a.initial}</span>
          <span className="min-w-0 flex-1">
            <span className="block text-xs-plus font-medium text-primary">{a.provider}</span>
            <span className="block truncate text-2xs text-muted">{a.email}</span>
          </span>
          <span className="flex items-center gap-1.5 text-2xs text-success-foreground">
            <span className="size-1.5 rounded-full bg-success" />
            Connected
          </span>
        </div>
      ))}
      <div className="flex items-center gap-1.5 rounded-md border border-dashed border-subtle px-3 py-1.5 text-2xs text-muted">
        <Plus className="size-3" />
        Connect account
      </div>
    </div>
  );
}

function MappingPicture() {
  const side = (label: string, name: string, provider: string) => (
    <div className="min-w-0 rounded-md border border-subtle bg-surface px-3 py-2">
      <span className="block text-2xs uppercase tracking-overline text-muted">{label}</span>
      <span className="block text-xs-plus font-medium text-primary">{name}</span>
      <span className="block text-2xs text-muted">{provider}</span>
    </div>
  );
  return (
    <div className={PANEL} aria-hidden="true">
      <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
        {side('Source', 'Personal', 'Google')}
        <ArrowRight className="size-4 text-accent" />
        {side('Destination', 'Work', 'Microsoft')}
      </div>
      <div className="my-1 h-px bg-subtle" />
      <div className="flex items-center justify-between">
        <span className="text-2xs text-secondary">Bidirectional sync</span>
        <span className="flex h-4 w-7 items-center rounded-full bg-surface-active px-0.5">
          <span className="size-3 rounded-full bg-secondary" />
        </span>
      </div>
    </div>
  );
}

function ActivityPicture() {
  const rows = [
    { change: 'Rescheduled', when: 'Just now', times: '09:00 → 11:00' },
    { change: 'New event', when: '2 minutes ago', times: '14:00–15:00' },
    { change: 'Cancelled', when: '9 minutes ago', times: '16:00–17:00', removed: true },
  ];
  return (
    <div className={PANEL} aria-hidden="true">
      {rows.map(r => (
        <div key={r.change} className="flex flex-col gap-1">
          <div className="flex justify-between gap-2">
            <span className="text-xs-plus text-primary">{r.change}</span>
            <span className="text-2xs tabular-nums text-muted">{r.when}</span>
          </div>
          <div className="flex items-center gap-2">
            <span className={cn('rounded-sm px-1.5 text-2xs', BUSY_FILL, r.removed && 'line-through opacity-50')}>Busy</span>
            <span className="font-mono text-2xs text-secondary">{r.times}</span>
            {r.removed && <span className="text-2xs text-muted">removed</span>}
          </div>
        </div>
      ))}
    </div>
  );
}

const ONE_TIME_CHIP = 'inline-flex h-5 items-center rounded-full border border-subtle px-2 text-2xs font-medium uppercase tracking-overline text-muted';
const ONGOING_CHIP = 'inline-flex h-5 items-center gap-1.5 rounded-full border border-transparent bg-success-subtle px-2 text-2xs font-medium uppercase tracking-overline text-success-foreground';

const STEPS = [
  {
    picture: <AccountsPicture />,
    ongoing: false,
    title: 'Connect your accounts',
    description: 'Approve access on Google’s or Microsoft’s own sign-in page. Connect as many accounts as you need.',
  },
  {
    picture: <MappingPicture />,
    ongoing: false,
    title: 'Create a sync mapping',
    description: 'Pick a source and a destination calendar. One-way by default, or bidirectional so each blocks the other.',
  },
  {
    picture: <ActivityPicture />,
    ongoing: true,
    title: 'Busy blocks follow your changes',
    description: 'Add, move, or cancel an event, and Calcloak creates, moves, or removes its busy block.',
  },
];

export function HowItWorks() {
  return (
    <HomeSection id="how-it-works" labelledBy="how-heading">
      <SectionHeading
        id="how-heading"
        overline="How it works"
        title="Set up once. It runs itself."
        description="You do the first two steps, and Calcloak takes it from there."
      />
      <ol className="mx-auto grid max-w-[560px] gap-4 lg:max-w-[1000px] lg:grid-cols-3">
        {STEPS.map((step, i) => (
          <li key={step.title} className="flex flex-col rounded-xl border border-subtle bg-surface">
            {step.picture}
            <div className="flex flex-1 flex-col px-5 pb-6 pt-4 md:px-6">
              <div className="flex items-center justify-between">
                <span className="font-mono text-xs text-accent" aria-hidden="true">{String(i + 1).padStart(2, '0')}</span>
                {step.ongoing
                  ? (
                      <span className={ONGOING_CHIP}>
                        <span className="status-pulse size-1.5 rounded-full bg-success" aria-hidden="true" />
                        Ongoing
                      </span>
                    )
                  : <span className={ONE_TIME_CHIP}>One-time</span>}
              </div>
              <h3 className="mt-3 font-heading text-base font-semibold tracking-[-0.01em] text-primary">{step.title}</h3>
              <p className="mt-1.5 text-pretty text-sm leading-[1.65] text-secondary">{step.description}</p>
            </div>
          </li>
        ))}
      </ol>
      <SectionLink href="/docs/how-its-built/#the-sync-engine">Read how the sync engine works</SectionLink>
    </HomeSection>
  );
}
