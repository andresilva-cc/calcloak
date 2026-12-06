import { Loader2 } from 'lucide-react';
import type React from 'react';

import { cn } from '../../lib/utils.js';

interface SpinnerProps {
  className?: string;
  size?: 'sm' | 'default' | 'lg';
  /** When provided, the spinner is announced to screen readers with this label. When absent, the spinner is decorative (aria-hidden). */
  label?: string;
}

export function Spinner({ className, size = 'default', label }: SpinnerProps): React.ReactElement {
  if (label !== undefined) {
    return (
      <span role="status" className="inline-flex items-center justify-center">
        <Loader2
          className={cn(
            'animate-spin text-accent',
            size === 'sm' && 'h-4 w-4',
            size === 'default' && 'h-5 w-5',
            size === 'lg' && 'h-6 w-6',
            className,
          )}
          aria-hidden="true"
        />
        <span className="sr-only">{label}</span>
      </span>
    );
  }

  return (
    <Loader2
      className={cn(
        'animate-spin text-accent',
        size === 'sm' && 'h-4 w-4',
        size === 'default' && 'h-5 w-5',
        size === 'lg' && 'h-6 w-6',
        className,
      )}
      aria-hidden="true"
    />
  );
}
