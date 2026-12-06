import { Check } from 'lucide-react';
import type React from 'react';
import { useTranslation } from 'react-i18next';

import { cn } from '../../lib/utils.js';

export interface StepperStep {
  label: string;
  href?: string;
}

interface StepperProps {
  steps: StepperStep[];
  currentStep: number;
  className?: string;
}

export function Stepper({ steps, currentStep, className }: StepperProps): React.ReactElement {
  const { t } = useTranslation();
  const currentStepLabel = steps[currentStep - 1]?.label ?? '';

  return (
    <nav aria-label={t('setup.stepper.progress_aria')} className={className}>
      {/* Mobile: "Step N of N" text + current step name (below sm) */}
      <div className="sm:hidden">
        <p className="mb-4 text-sm font-medium text-secondary">
          {t('setup.stepper.step_of', { current: currentStep, total: steps.length })}
          {currentStepLabel && (
            <>
              {': '}
              <span className="text-primary">{currentStepLabel}</span>
            </>
          )}
        </p>
      </div>

      {/* Desktop: ring stepper with continuous gradient line (sm and above) */}
      <div className="hidden sm:block w-full pb-8">
        {/* Continuous line behind dots */}
        <div className="relative flex items-start justify-between">
          {/* Background line — spans from first dot center to last dot center */}
          <div
            className="pointer-events-none absolute top-[9px] h-0.5 rounded-full"
            aria-hidden="true"
            style={{
              // Position from center of first dot to center of last dot
              // Each step is flex-1, so center of first = 50%/N, center of last = 100% - 50%/N
              left: `calc(50% / ${steps.length})`,
              right: `calc(50% / ${steps.length})`,
              background: (() => {
                const progress = steps.length > 1 ? (currentStep - 1) / (steps.length - 1) : 1;
                return `linear-gradient(90deg, var(--color-accent) 0%, var(--color-violet) ${progress * 100}%, var(--color-subtle) ${progress * 100}%)`;
              })(),
            }}
          />

          {/* Step dots + labels */}
          {steps.map((step, index) => {
            const stepNumber = index + 1;
            const isComplete = stepNumber < currentStep;
            const isCurrent = stepNumber === currentStep;
            const isActive = isComplete || isCurrent;

            return (
              <div key={step.label} className="relative z-10 flex flex-col items-center flex-1">
                {/* Ring */}
                <div
                  className={cn(
                    'flex h-5 w-5 items-center justify-center rounded-full border-2 transition-all duration-[150ms] bg-canvas',
                    isActive && 'border-accent',
                    !isActive && 'border-subtle',
                  )}
                  aria-current={isCurrent ? 'step' : undefined}
                >
                  {isComplete
                    ? <Check className="h-3 w-3 text-accent" aria-hidden="true" />
                    : (
                        <div
                          className={cn(
                            'h-2 w-2 rounded-full transition-all duration-[150ms]',
                            isCurrent && 'bg-accent',
                            !isActive && 'bg-subtle',
                          )}
                        />
                      )}
                </div>
                <span
                  className={cn(
                    'mt-2 text-xs font-medium',
                    isComplete && 'text-primary',
                    isCurrent && 'text-accent font-semibold',
                    !isActive && 'text-muted',
                  )}
                >
                  {step.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    </nav>
  );
}
