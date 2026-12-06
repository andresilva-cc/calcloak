import type React from 'react';

import { cn } from '../../lib/utils.js';

type SyncStatus = 'healthy' | 'warning' | 'error' | 'inactive';

const statusDotStyles: Record<SyncStatus, string> = {
  healthy: 'bg-success status-dot-pulse',
  warning: 'bg-warning',
  error: 'bg-error',
  inactive: 'bg-muted',
};

const statusLabelStyles: Record<SyncStatus, string> = {
  healthy: 'text-success',
  warning: 'text-warning',
  error: 'text-error',
  inactive: 'text-muted',
};

interface SyncStatusIndicatorProps extends React.HTMLAttributes<HTMLDivElement> {
  status: SyncStatus;
  label: string;
}

function SyncStatusIndicator({ className, status, label, ...props }: SyncStatusIndicatorProps): React.ReactElement {
  return (
    <div
      className={cn('flex items-center gap-2', className)}
      {...props}
    >
      <span
        className={cn(
          'inline-block h-2 w-2 rounded-full shrink-0',
          statusDotStyles[status],
        )}
        aria-hidden="true"
      />
      <span className={cn('text-sm', statusLabelStyles[status])}>{label}</span>
    </div>
  );
}

export { SyncStatusIndicator };
export type { SyncStatus, SyncStatusIndicatorProps };
