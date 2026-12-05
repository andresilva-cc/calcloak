import { GradientSeparator } from '@calcloak/ui/gradient-separator';
import { cn } from '@calcloak/ui/utils';

interface HomeSectionProps {
  id: string;
  labelledBy: string;
  band?: boolean;
  className?: string;
  children: React.ReactNode;
}

/** Shared wrapper so every homepage section below the hero has the same spacing and top separator. */
export function HomeSection({ id, labelledBy, band = false, className, children }: HomeSectionProps) {
  return (
    <section id={id} aria-labelledby={labelledBy} className={cn('relative px-6 py-16 md:py-24', band && 'bg-surface', className)}>
      <GradientSeparator className="absolute inset-x-0 top-0 mx-auto w-full max-w-[560px]" />
      {children}
    </section>
  );
}
