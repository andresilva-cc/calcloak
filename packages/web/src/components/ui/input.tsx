import { Eye, EyeOff } from 'lucide-react';
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../lib/utils.js';

interface InputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  type?: React.HTMLInputTypeAttribute;
  error?: boolean;
  leftIcon?: React.ReactNode;
  rightIcon?: React.ReactNode;
}

const Input = React.forwardRef<HTMLInputElement, InputProps>(
  ({ className, type = 'text', error, leftIcon, rightIcon, ...props }, ref) => {
    const { t } = useTranslation();
    const [showPassword, setShowPassword] = useState(false);
    const isPassword = type === 'password';
    const effectiveType = isPassword ? (showPassword ? 'text' : 'password') : type;

    return (
      <div className="relative w-full">
        {leftIcon && (
          <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted">
            {leftIcon}
          </span>
        )}
        <input
          type={effectiveType}
          className={cn(
            'flex h-10 w-full rounded-lg border border-subtle bg-surface px-3 py-2.5 text-sm text-primary transition-[border-color,box-shadow] duration-150 ease-in-out placeholder:text-muted hover:border-emphasis focus-visible:border-focus-ring focus-visible:outline-none focus-visible:shadow-[var(--shadow-focus-accent)] disabled:cursor-not-allowed disabled:bg-canvas disabled:opacity-50 file:border-0 file:bg-transparent file:text-sm file:font-medium',
            error && 'border-error focus-visible:border-error focus-visible:shadow-[var(--shadow-focus-error)]',
            leftIcon && 'pl-10',
            (rightIcon || isPassword) && 'pr-10',
            className,
          )}
          ref={ref}
          {...props}
        />
        {isPassword && (
          <button
            type="button"
            onClick={() => { setShowPassword(prev => !prev); }}
            className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-7 w-7 items-center justify-center rounded text-muted hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring"
            aria-label={showPassword ? t('input.hide_password') : t('input.show_password')}
          >
            {showPassword
              ? <EyeOff className="h-4 w-4" aria-hidden="true" />
              : <Eye className="h-4 w-4" aria-hidden="true" />}
          </button>
        )}
        {!isPassword && rightIcon && (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-muted">
            {rightIcon}
          </span>
        )}
      </div>
    );
  },
);
Input.displayName = 'Input';

export { Input };
export type { InputProps };
