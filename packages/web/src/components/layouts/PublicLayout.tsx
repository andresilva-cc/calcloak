import type React from 'react';

import { useBrowserLocale } from '../../hooks/useBrowserLocale.js';
import { PublicHeader } from '../PublicHeader.js';

interface PublicLayoutProps {
  children: React.ReactNode;
}

export function PublicLayout({ children }: PublicLayoutProps): React.ReactElement {
  useBrowserLocale();

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <PublicHeader showSignIn={false} />
      <div className="flex flex-1 flex-col items-center justify-center p-6">
        <div className="w-full max-w-sm">
          {children}
        </div>
      </div>
    </div>
  );
}
