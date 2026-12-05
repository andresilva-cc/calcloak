import { AlertCircle, AlertTriangle, CheckCircle, Info } from 'lucide-react';
import React from 'react';

import { cn } from '../../lib/utils.js';

type AlertVariant = 'success' | 'warning' | 'error' | 'info';

const alertStyles: Record<AlertVariant, string> = {
  success: 'bg-success-subtle border-success/20 text-success-foreground',
  warning: 'bg-warning-subtle border-warning/20 text-warning-foreground',
  error: 'bg-error-subtle border-error/20 text-error-foreground',
  info: 'bg-info-subtle border-info/20 text-info-foreground',
};

const alertIconStyles: Record<AlertVariant, string> = {
  success: 'text-success',
  warning: 'text-warning',
  error: 'text-error',
  info: 'text-info',
};

const AlertIcon = ({ variant }: { variant: AlertVariant }): React.ReactElement => {
  const className = cn('h-4 w-4 shrink-0', alertIconStyles[variant]);
  if (variant === 'success') return <CheckCircle className={className} aria-hidden="true" />;
  if (variant === 'warning') return <AlertTriangle className={className} aria-hidden="true" />;
  if (variant === 'error') return <AlertCircle className={className} aria-hidden="true" />;
  return <Info className={className} aria-hidden="true" />;
};

interface AlertProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: AlertVariant;
}

const Alert = React.forwardRef<HTMLDivElement, AlertProps>(
  ({ className, variant = 'info', children, ...props }, ref) => (
    <div
      ref={ref}
      role="alert"
      className={cn(
        'flex items-center gap-3 rounded-lg border p-3 px-4',
        alertStyles[variant],
        className,
      )}
      {...props}
    >
      <AlertIcon variant={variant} />
      <div className="flex-1 min-w-0">{children}</div>
    </div>
  ),
);
Alert.displayName = 'Alert';

const AlertTitle = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLHeadingElement>>(
  ({ className, ...props }, ref) => (
    <h5
      ref={ref}
      className={cn('mb-0.5 text-sm font-medium leading-none tracking-tight', className)}
      {...props}
    />
  ),
);
AlertTitle.displayName = 'AlertTitle';

const AlertDescription = React.forwardRef<HTMLParagraphElement, React.HTMLAttributes<HTMLParagraphElement>>(
  ({ className, ...props }, ref) => (
    <div
      ref={ref}
      className={cn('text-sm opacity-90', className)}
      {...props}
    />
  ),
);
AlertDescription.displayName = 'AlertDescription';

export { Alert, AlertDescription, AlertTitle };
export type { AlertVariant };
