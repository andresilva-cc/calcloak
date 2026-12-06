import { User } from 'lucide-react';
import type React from 'react';

import { cn } from '../../lib/utils.js';

type AvatarSize = 'sm' | 'default' | 'lg';

const sizeStyles: Record<AvatarSize, string> = {
  sm: 'h-8 w-8 text-xs',
  default: 'h-10 w-10 text-sm',
  lg: 'h-12 w-12 text-base',
};

const iconSizeStyles: Record<AvatarSize, string> = {
  sm: 'h-4 w-4',
  default: 'h-5 w-5',
  lg: 'h-6 w-6',
};

interface AvatarProps extends React.HTMLAttributes<HTMLDivElement> {
  src?: string;
  alt?: string;
  name?: string;
  size?: AvatarSize;
}

function Avatar({ className, src, alt, name, size = 'default', ...props }: AvatarProps): React.ReactElement {
  const initials = name ? name.trim().charAt(0).toUpperCase() : null;

  return (
    <div
      className={cn(
        'relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border-2 border-subtle bg-accent-subtle',
        sizeStyles[size],
        className,
      )}
      {...props}
    >
      {src
        ? (
            <img
              src={src}
              alt={alt ?? name ?? 'avatar'}
              className="h-full w-full object-cover"
            />
          )
        : initials
          ? (
              <span className="font-medium text-accent">{initials}</span>
            )
          : (
              <User className={cn('text-accent', iconSizeStyles[size])} aria-hidden="true" />
            )}
    </div>
  );
}

export { Avatar };
export type { AvatarSize, AvatarProps };
