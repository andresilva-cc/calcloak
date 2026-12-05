import { ArrowRight } from 'lucide-react';
import Link from 'next/link';

export function SectionLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <p className="mt-10 text-center">
      <Link href={href} className="inline-flex items-center gap-1.5 text-sm font-medium text-accent underline-offset-4 hover:text-accent-hover hover:underline">
        {children}
        <ArrowRight className="size-3.5" aria-hidden="true" />
      </Link>
    </p>
  );
}
