import { cn } from '@calcloak/ui/utils';

interface SectionHeadingProps {
  id: string;
  overline: string;
  title: React.ReactNode;
  description?: React.ReactNode;
  size?: 'default' | 'lg';
  className?: string;
}

export function SectionHeading({ id, overline, title, description, size = 'default', className }: SectionHeadingProps) {
  return (
    <div className={cn('mx-auto mb-12 max-w-[640px] text-center md:mb-14', className)}>
      <p className="gradient-text mb-3 font-heading text-xs font-semibold uppercase tracking-overline">{overline}</p>
      <h2
        id={id}
        className={cn(
          'text-balance font-heading text-primary',
          size === 'lg'
            ? 'mb-4 text-[clamp(28px,4vw,40px)] font-bold leading-[1.1] tracking-[-0.03em]'
            : 'mb-3 text-[clamp(26px,4vw,32px)] font-semibold leading-[1.15] tracking-[-0.025em]',
        )}
      >
        {title}
      </h2>
      {description && <p className="text-balance text-sm-plus leading-[1.7] text-secondary">{description}</p>}
    </div>
  );
}
