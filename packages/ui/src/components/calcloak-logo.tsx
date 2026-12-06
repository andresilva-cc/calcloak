import { Slot, Slottable } from '@radix-ui/react-slot';
import type React from 'react';

import { cn } from '../lib/utils';

export interface CalcloakMarkProps {
  /** Size of the mark in pixels */
  size?: number;
  className?: string;
}

/**
 * Calcloak logo mark. Back shape uses `.logo-back-shape` (see theme.css): `muted` at rest,
 * `accent` when an ancestor `.logo` is hovered. Front shape uses `--color-primary`.
 */
export function CalcloakMark({ size = 24, className }: CalcloakMarkProps): React.ReactElement {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      aria-hidden="true"
      className={cn('shrink-0', className)}
    >
      <rect className="logo-back-shape" x="1" y="3" width="13" height="13" rx="3.25" />
      <rect className="logo-front-shape" x="7" y="6" width="13" height="13" rx="3.25" fill="var(--color-primary)" />
    </svg>
  );
}

export interface CalcloakLogoProps {
  /** 'horizontal' = mark left of wordmark (header); 'vertical' = mark above wordmark */
  variant?: 'horizontal' | 'vertical';
  /** Size of the mark in pixels */
  markSize?: number;
  className?: string;
  /** Render into the single child element (e.g. a router link) instead of a <span>. */
  asChild?: boolean;
  children?: React.ReactNode;
}

/**
 * Calcloak brand logo: inline SVG mark + HTML wordmark. Router-agnostic: pass `asChild`
 * with a link element as the only child to make it navigable.
 */
export function CalcloakLogo({
  variant = 'horizontal',
  markSize = 24,
  className,
  asChild = false,
  children,
}: CalcloakLogoProps): React.ReactElement {
  const Comp = asChild ? Slot : 'span';
  return (
    <Comp
      className={cn(
        'logo inline-flex items-center',
        variant === 'horizontal' ? 'flex-row gap-2' : 'flex-col gap-1',
        className,
      )}
    >
      <Slottable>{children}</Slottable>
      <CalcloakMark size={markSize} />
      <span className="font-medium text-base text-primary tracking-[-0.02em]">Calcloak</span>
    </Comp>
  );
}
