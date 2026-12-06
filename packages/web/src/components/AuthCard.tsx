import type React from 'react';

import { CalcloakLogo } from './CalcloakLogo.js';

interface AuthCardProps {
  /** Page title — rendered as an h1. spec: heading-4 (20px, Jakarta Sans 600, tracking -0.01em) */
  title: string;
  children: React.ReactNode;
}

/**
 * Shared card shell for all auth pages (login, register, forgot/reset password).
 * Spec: bg-surface, border-subtle, rounded-xl, p-8, shadow-lg, layout-form (max-w-sm).
 * Includes the logo lockup (design-system §5.23) above the title.
 */
export function AuthCard({ title, children }: AuthCardProps): React.ReactElement {
  return (
    <div className="rounded-xl border border-subtle bg-surface p-8 shadow-lg">
      <div className="mb-6 flex justify-center">
        <CalcloakLogo variant="vertical" markSize={24} />
      </div>
      <h1 className="mb-6 text-center font-heading text-xl font-semibold leading-[1.25] tracking-[-0.01em] text-primary">
        {title}
      </h1>
      {children}
    </div>
  );
}
