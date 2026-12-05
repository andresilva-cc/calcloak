import { ArrowRight, Check } from 'lucide-react';
import Link from 'next/link';

import { Button } from '@calcloak/ui/button';

import { codePre } from '@/components/code-pre';
import { RenderedHast } from '@/components/rendered-hast';
import { highlight } from '@/lib/highlight';
import { GIT_CLONE_URL } from '@/lib/site';

import { HomeSection } from './home-section';
import { SectionHeading } from './section-heading';

const LOCAL_SETUP = `git clone ${GIT_CLONE_URL}
cd calcloak
npm ci
# Add your keys and OAuth credentials
cp .env.example .env
# Postgres 16 and Redis 7
docker compose up -d
npm run db:migrate
# Terminal 1: API on :3000
npm -w @calcloak/api run dev
# Terminal 2: sync worker
npm -w @calcloak/engine run dev
# Terminal 3: app on :5173
npm -w @calcloak/web run dev`;

const REQUIREMENTS = ['Node.js 22 and npm 10+', 'Docker', 'Your own OAuth app'];

export async function SelfHost() {
  const tree = await highlight(LOCAL_SETUP, 'bash');

  return (
    <HomeSection id="self-host" labelledBy="self-host-heading">
      <SectionHeading
        id="self-host-heading"
        overline="Self-host"
        title="Run your own"
        description="Run Calcloak locally with the commands below, then follow the guide to deploy it to a public server."
      />
      <div className="mx-auto max-w-[760px]">
        <ul className="flex flex-wrap justify-center gap-2" aria-label="Requirements">
          {REQUIREMENTS.map(r => (
            <li key={r} className="inline-flex items-center gap-1.5 rounded-full border border-subtle bg-surface px-3 py-1 text-xs text-secondary">
              <Check className="size-3.5 text-accent" aria-hidden="true" />
              {r}
            </li>
          ))}
        </ul>
        <p className="mb-6 mt-3 text-pretty text-center text-xs text-muted">
          Create your OAuth app first (30–60 minutes per provider). The commands then take about 15 minutes.
        </p>
        <RenderedHast tree={tree} pre={codePre({ ariaLabel: 'Local setup commands', className: 'rounded-xl' })} />
        <p className="mt-4 text-balance text-center text-sm text-secondary">
          Then open
          {' '}
          <code className="font-mono text-primary [font-variant-ligatures:none]">http://localhost:5173</code>
          {' '}
          and sign in with your email. Locally, the sign-in link prints in the API terminal.
        </p>
        <div className="mt-8 flex justify-center">
          <Button size="lg" asChild>
            <Link href="/docs/self-hosting/">
              Read the self-hosting guide
              <ArrowRight className="size-4" aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </div>
    </HomeSection>
  );
}
