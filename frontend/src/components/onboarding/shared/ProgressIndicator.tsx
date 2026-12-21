import React from 'react';
import { Check, Lock, Download, Mic, User, BrainCircuit } from 'lucide-react';
import { useI18n } from '@/i18n';

interface ProgressIndicatorProps {
  current: number;
  total: number;
  onStepClick?: (step: number) => void;
}

const steps = [
  { label: 'onboarding.stepWelcome', icon: Lock },
  { label: 'onboarding.stepOverview', icon: BrainCircuit },
  { label: 'onboarding.stepDownloads', icon: Download },
  { label: 'onboarding.stepName', icon: User },
  { label: 'onboarding.stepAudio', icon: Mic },
] as const;

export function ProgressIndicator({ current, total, onStepClick }: ProgressIndicatorProps) {
  const { t } = useI18n();
  const visibleSteps = Array.from({ length: total }, (_, i) => i + 1);

  return (
    <div role="group" aria-label={t('onboarding.setupSteps')}>
      <div className="flex items-center justify-center gap-2">
        {visibleSteps.map((step, index) => {
          const isActive = step === current;
          const isCompleted = step < current;
          const isClickable = isCompleted && onStepClick;
          const StepIcon = steps[index]?.icon ?? Check;
          const label = t('onboarding.progressStep', { number: step, total });

          return (
            <React.Fragment key={step}>
              {/* Step Circle */}
              <button
                aria-label={label}
                aria-current={isActive ? 'step' : undefined}
                onClick={() => isClickable && onStepClick(step)}
                disabled={!isClickable}
                 title={steps[index] ? t(steps[index].label) : label}
                className={`flex h-8 w-8 items-center justify-center rounded-full ${
                  isCompleted
                    ? 'bg-af-success/10 text-af-success'
                    : isActive
                      ? 'bg-af-accent text-af-on-accent'
                      : 'bg-af-hover text-af-text-3'
                } ${isClickable ? 'hover:bg-af-success/20' : 'cursor-default'}`}
              >
                {isCompleted ? (
                  <Check className="h-4 w-4" />
                ) : (
                  <StepIcon className="h-4 w-4" />
                )}
              </button>

              {/* Connector Line */}
              {index < visibleSteps.length - 1 && (
                <div
                  className={`h-0.5 w-6 transition-colors duration-150 ${
                    isCompleted ? 'bg-af-success' : 'bg-af-border-strong'
                  }`}
                />
              )}
            </React.Fragment>
          );
        })}
      </div>
    </div>
  );
}
