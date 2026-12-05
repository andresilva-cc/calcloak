import { Slot } from '@radix-ui/react-slot';
import { cva } from 'class-variance-authority';
import type { VariantProps } from 'class-variance-authority';
import React from 'react';

import { cn } from '../lib/utils';

const buttonVariants = cva(
  'inline-flex cursor-pointer items-center justify-center gap-2 whitespace-nowrap font-medium transition-all duration-[150ms] ease-in-out focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:ring-offset-canvas disabled:cursor-not-allowed disabled:opacity-50',
  {
    variants: {
      variant: {
        'default':
          'rounded-lg bg-surface border border-subtle text-primary [&:not(:disabled)]:hover:bg-surface-hover [&:not(:disabled)]:hover:border-emphasis [&:not(:disabled)]:active:bg-surface-active [&:not(:disabled)]:active:scale-[0.98]',
        'primary':
          'rounded-lg bg-accent border-none text-accent-foreground [&:not(:disabled)]:hover:bg-accent-hover [&:not(:disabled)]:active:bg-accent-active [&:not(:disabled)]:active:scale-[0.98]',
        'gradient-cta':
          'btn-gradient rounded-lg [background:var(--gradient-btn)] hover:[background:var(--gradient-btn-hover)] hover:shadow-[var(--shadow-glow-accent)] active:scale-[0.98] border-none text-accent-foreground font-heading font-semibold',
        'destructive':
          'rounded-lg bg-error-fill border-none text-white [&:not(:disabled)]:hover:bg-error-fill-hover [&:not(:disabled)]:active:bg-error-fill-active [&:not(:disabled)]:active:scale-[0.98]',
        'ghost':
          'rounded-lg bg-transparent border-none text-secondary [&:not(:disabled)]:hover:bg-surface-hover [&:not(:disabled)]:hover:text-primary [&:not(:disabled)]:active:bg-surface-active',
        'link':
          'bg-transparent border-none text-accent p-0 underline-offset-4 [&:not(:disabled)]:hover:text-accent-hover [&:not(:disabled)]:hover:underline',
      },
      size: {
        'sm': 'h-8 px-3 text-xs',
        'default': 'h-10 px-4 text-sm',
        'lg': 'h-12 px-6 text-base',
        'icon': 'h-10 w-10',
        'icon-sm': 'h-8 w-8',
        'icon-lg': 'h-12 w-12',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
  VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : 'button';
    return (
      <Comp
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';

export { Button, buttonVariants };
