import type React from 'react';
import { useTranslation } from 'react-i18next';

import { AppHeader } from '../AppHeader.js';
import { Stepper } from '../ui/stepper.js';
import type { StepperStep } from '../ui/stepper.js';

interface WizardLayoutProps {
  children: React.ReactNode;
  steps: StepperStep[];
  currentStep: number;
}

export function WizardLayout({ children, steps, currentStep }: WizardLayoutProps): React.ReactElement {
  const { t } = useTranslation();

  return (
    <div className="flex min-h-screen flex-col bg-canvas">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:z-50 focus:top-4 focus:left-4 focus:rounded-md focus:bg-accent focus:px-4 focus:py-2 focus:text-sm focus:font-medium focus:text-accent-foreground focus:ring-2 focus:ring-focus-ring focus:ring-offset-2 ring-offset-canvas"
      >
        {t('common.skip_to_main')}
      </a>
      <AppHeader wizardMode />
      <div className="mx-auto max-w-2xl px-4 sm:px-6 pb-16 w-full">
        <div className="py-8">
          <Stepper steps={steps} currentStep={currentStep} />
        </div>
        <main id="main-content">
          {children}
        </main>
      </div>
    </div>
  );
}
