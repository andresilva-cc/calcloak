import { Check, Minus } from 'lucide-react';

import { HomeSection } from './home-section';
import { SectionHeading } from './section-heading';
import { SectionLink } from './section-link';

const COPIED = ['Start and end time', 'The title “Busy”', 'A hidden tag with the source event’s ID'];
const NEVER_COPIED = ['Event title', 'Description', 'Attendees', 'Location', 'Conferencing links', 'Color and reminders'];

const FACTS = [
  { title: 'Not stored', body: 'The database keeps event IDs and times to manage busy blocks. Never titles, descriptions, locations, or attendees.' },
  { title: 'Encrypted at rest', body: <>OAuth tokens and webhook secrets are encrypted with <span className="whitespace-nowrap">AES-256-GCM</span>, using a key only your server holds.</> },
  { title: 'Your infrastructure', body: 'Your server, your database, your OAuth apps. No hosted service sits between your calendars.' },
];

const CARD_TITLE = 'mb-4 font-heading text-base font-semibold tracking-[-0.01em] text-primary';

export function Privacy() {
  return (
    <HomeSection id="privacy" labelledBy="privacy-heading">
      <SectionHeading
        id="privacy-heading"
        overline="Privacy"
        title="Only time crosses over"
        description="A busy block has a start, an end, the word “Busy”, and a hidden ID. Nothing else leaves the source calendar."
      />
      <div className="mx-auto grid max-w-[1000px] gap-4 md:grid-cols-2">
        <div className="rounded-xl border border-emphasis bg-surface p-6 md:p-8">
          <h3 className={CARD_TITLE}>Copied to the busy block</h3>
          <ul className="space-y-2.5">
            {COPIED.map(item => (
              <li key={item} className="flex items-center gap-3 text-sm text-primary">
                <Check className="size-4 shrink-0 text-accent" aria-hidden="true" />
                {item}
              </li>
            ))}
          </ul>
        </div>
        <div className="rounded-xl border border-subtle p-6 md:p-8">
          <h3 className={CARD_TITLE}>Never copied</h3>
          <ul className="grid gap-x-6 gap-y-2.5 sm:grid-cols-2 md:grid-cols-1 lg:grid-cols-2">
            {NEVER_COPIED.map(item => (
              <li key={item} className="flex items-center gap-3 text-sm text-secondary">
                <Minus className="size-4 shrink-0 text-muted" aria-hidden="true" />
                {item}
              </li>
            ))}
          </ul>
        </div>
      </div>
      <dl className="mx-auto mt-12 grid max-w-[1000px] gap-8 md:grid-cols-3">
        {FACTS.map(f => (
          <div key={f.title}>
            <dt className="mb-1.5 font-heading text-base font-semibold tracking-[-0.01em] text-primary">{f.title}</dt>
            <dd className="text-pretty text-sm leading-[1.65] text-secondary">{f.body}</dd>
          </div>
        ))}
      </dl>
      <SectionLink href="/docs/how-its-built/#privacy-model">Read the privacy model</SectionLink>
    </HomeSection>
  );
}
