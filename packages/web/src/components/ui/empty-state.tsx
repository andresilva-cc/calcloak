import type React from 'react';

import { cn } from '../../lib/utils.js';
import { Button } from './button.js';

interface EmptyStateProps extends React.HTMLAttributes<HTMLDivElement> {
  icon: React.ReactNode;
  heading: string;
  description?: string;
  action?: {
    label: string;
    onClick: () => void;
  };
}

function EmptyState({ className, icon, heading, description, action, ...props }: EmptyStateProps): React.ReactElement {
  return (
    <div
      className={cn('flex flex-col items-center text-center py-12 px-6 max-w-xs mx-auto', className)}
      {...props}
    >
      <div className="mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-surface-hover text-muted">
        {icon}
      </div>
      <h2 className="mb-2 text-lg font-semibold text-primary font-heading">
        {heading}
      </h2>
      {description && (
        <p className="mb-6 text-sm text-secondary">{description}</p>
      )}
      {action && (
        <Button variant="primary" onClick={action.onClick}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

export { EmptyState };
export type { EmptyStateProps };
