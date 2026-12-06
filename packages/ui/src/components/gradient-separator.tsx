import type React from 'react';

import { cn } from '../lib/utils';

interface GradientSeparatorProps {
  className?: string;
}

export function GradientSeparator({ className }: GradientSeparatorProps): React.ReactElement {
  return (
    <hr
      className={cn('h-px border-none [background:var(--gradient-line)]', className)}
      aria-hidden="true"
    />
  );
}
