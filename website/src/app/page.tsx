import type { Metadata } from 'next';

import { Features } from '@/components/home/features';
import { Hero } from '@/components/home/hero';
import { HowItWorks } from '@/components/home/how-it-works';
import { OpenSource } from '@/components/home/open-source';
import { Privacy } from '@/components/home/privacy';
import { SelfHost } from '@/components/home/self-host';

export const metadata: Metadata = {
  alternates: { canonical: '/' },
};

export default function HomePage() {
  return (
    <div className="relative overflow-x-clip">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 opacity-30"
        style={{ backgroundImage: 'radial-gradient(circle, var(--color-subtle) 0.8px, transparent 0.8px)', backgroundSize: '32px 32px' }}
      />
      <div aria-hidden="true" className="pointer-events-none absolute left-[10%] top-0 h-[900px] w-4/5" style={{ background: 'var(--glow-hero)' }} />
      <div className="relative">
        <Hero />
        <HowItWorks />
        <Features />
        <Privacy />
        <SelfHost />
        <OpenSource />
      </div>
    </div>
  );
}
