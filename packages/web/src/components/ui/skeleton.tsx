import type React from 'react';

import { cn } from '../../lib/utils.js';

type SkeletonProps = React.HTMLAttributes<HTMLDivElement>;

function Skeleton({ className, ...props }: SkeletonProps): React.ReactElement {
  return (
    <div
      className={cn('animate-pulse rounded-md bg-surface-hover', className)}
      {...props}
    />
  );
}

function SkeletonText({ className, ...props }: SkeletonProps): React.ReactElement {
  return <Skeleton className={cn('h-4 w-3/4', className)} {...props} />;
}

function SkeletonHeading({ className, ...props }: SkeletonProps): React.ReactElement {
  return <Skeleton className={cn('h-6 w-1/2', className)} {...props} />;
}

function SkeletonAvatar({ className, ...props }: SkeletonProps): React.ReactElement {
  return <Skeleton className={cn('h-10 w-10 rounded-full', className)} {...props} />;
}

function SkeletonButton({ className, ...props }: SkeletonProps): React.ReactElement {
  return <Skeleton className={cn('h-10 w-24 rounded-lg', className)} {...props} />;
}

function SkeletonInput({ className, ...props }: SkeletonProps): React.ReactElement {
  return <Skeleton className={cn('h-10 w-full rounded-lg', className)} {...props} />;
}

function SkeletonCard({ className, ...props }: SkeletonProps): React.ReactElement {
  return <Skeleton className={cn('rounded-xl', className)} {...props} />;
}

export {
  Skeleton,
  SkeletonAvatar,
  SkeletonButton,
  SkeletonCard,
  SkeletonHeading,
  SkeletonInput,
  SkeletonText,
};
