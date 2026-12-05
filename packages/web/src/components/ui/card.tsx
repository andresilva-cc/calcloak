import React from 'react';

import { cn } from '../../lib/utils.js';

const Card = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('rounded-xl border border-subtle bg-surface p-6', className)}
      {...props}
    />
  ),
);
Card.displayName = 'Card';

const CardGradientBorder = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('gradient-border-hover rounded-xl border border-subtle bg-surface p-6', className)}
      {...props}
    />
  ),
);
CardGradientBorder.displayName = 'CardGradientBorder';

interface CardStatProps extends React.HTMLAttributes<HTMLDivElement> {
  label: string;
  value: string;
  description?: string;
}

const CardStat = React.forwardRef<HTMLDivElement, CardStatProps>(
  ({ className, label, value, description, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('rounded-xl border border-subtle bg-surface p-6', className)}
      {...props}
    >
      <p className="text-xs font-semibold uppercase tracking-overline text-secondary">{label}</p>
      <p className="mt-1 text-4xl font-semibold bg-[image:var(--gradient-text)] bg-clip-text text-transparent font-heading">{value}</p>
      {description && (
        <p className="mt-1 text-sm text-secondary">{description}</p>
      )}
    </div>
  ),
);
CardStat.displayName = 'CardStat';

const CardSyncStatus = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('rounded-xl border border-subtle border-l-2 border-l-accent bg-surface p-6 shadow-[var(--shadow-xs)]', className)}
      {...props}
    />
  ),
);
CardSyncStatus.displayName = 'CardSyncStatus';

const CardHeader = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('flex flex-col space-y-1.5', className)}
      {...props}
    />
  ),
);
CardHeader.displayName = 'CardHeader';

const CardTitle = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h3
      ref={ref}
      className={cn('text-lg font-semibold leading-tight tracking-tight text-primary font-heading', className)}
      {...props}
    />
  ),
);
CardTitle.displayName = 'CardTitle';

const CardDescription = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(
  ({ className, ...props }, ref) => (
    <p
      ref={ref}
      className={cn('text-sm text-secondary', className)}
      {...props}
    />
  ),
);
CardDescription.displayName = 'CardDescription';

const CardContent = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('pt-0', className)}
      {...props}
    />
  ),
);
CardContent.displayName = 'CardContent';

const CardFooter = React.forwardRef<HTMLDivElement, React.HTMLAttributes<HTMLDivElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('flex items-center pt-0', className)}
      {...props}
    />
  ),
);
CardFooter.displayName = 'CardFooter';

export {
  Card,
  CardContent,
  CardDescription,
  CardFooter,
  CardGradientBorder,
  CardHeader,
  CardStat,
  CardSyncStatus,
  CardTitle,
};
