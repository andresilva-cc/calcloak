import { ArrowLeftRight, BellRing, CalendarRange, Repeat, ShieldCheck, Zap } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';

import { HomeSection } from './home-section';
import { SectionHeading } from './section-heading';

interface Feature {
  icon: LucideIcon;
  title: string;
  description: string;
}

const FEATURES: Feature[] = [
  {
    icon: CalendarRange,
    title: 'Google and Microsoft',
    description: 'Google Calendar, Google Workspace, Outlook.com, and Microsoft 365, in any mix. Sync several calendars into one, or one into several.',
  },
  {
    icon: ArrowLeftRight,
    title: 'Bidirectional without loops',
    description: 'Busy blocks are never copied back as events. A database link, not a tag anyone can copy, proves Calcloak wrote them.',
  },
  {
    icon: Zap,
    title: 'Webhooks, with polling as backup',
    description: 'With a public HTTPS URL, changes arrive in seconds. Without one, or if a webhook drops, polling catches up within 15 minutes (hourly for read-only subscribed calendars).',
  },
  {
    icon: ShieldCheck,
    title: 'Delete safety',
    description: 'If one sync would delete 50 or more blocks and at least 40% of a mapping’s blocks, Calcloak pauses it and asks you first.',
  },
  {
    icon: Repeat,
    title: 'Recurring and all-day events',
    description: 'Each occurrence of a series gets its own block. All-day events stay all-day, and times match across time zones.',
  },
  {
    icon: BellRing,
    title: 'Alerts when access breaks',
    description: 'If an account needs reconnecting or loses calendar access, Calcloak tells you in the app and by email.',
  },
];

export function Features() {
  return (
    <HomeSection id="features" labelledBy="features-heading" band>
      <SectionHeading
        id="features-heading"
        overline="Features"
        title="Sync that fails safe"
        description="Calendar APIs drop webhooks and return partial data. Calcloak is built for that."
      />
      <ul className="mx-auto grid max-w-[1000px] overflow-hidden rounded-xl border border-subtle bg-subtle [gap:1px] md:grid-cols-2 lg:grid-cols-3">
        {FEATURES.map(({ icon: Icon, title, description }) => (
          <li key={title} className="flex flex-col items-start bg-canvas p-6 md:p-8">
            <div className="mb-4 flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent-subtle">
              <Icon size={20} strokeWidth={1.5} className="text-accent" aria-hidden="true" />
            </div>
            <h3 className="mb-1.5 font-heading text-base font-semibold tracking-[-0.01em] text-primary">{title}</h3>
            <p className="max-w-[60ch] text-pretty text-sm leading-[1.65] text-secondary">{description}</p>
          </li>
        ))}
      </ul>
    </HomeSection>
  );
}
