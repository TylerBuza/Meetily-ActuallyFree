import React from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import { cn } from '@/lib/utils';
import { ProgressIndicator } from './shared/ProgressIndicator';
import { useOnboarding } from '@/contexts/OnboardingContext';
import type { OnboardingContainerProps } from '@/types/onboarding';
import { useI18n } from '@/i18n';
import { UiLanguagePicker } from '@/components/settings/UiLanguagePicker';

export function OnboardingContainer({
  title,
  description,
  children,
  step,
  totalSteps = 5,
  stepOffset = 0,
  hideProgress = false,
  className,
  showNavigation = false,
  onNext,
  onPrevious,
  canGoNext = true,
  canGoPrevious = true,
}: OnboardingContainerProps) {
  const { goToStep, goPrevious, goNext } = useOnboarding();
  const { t } = useI18n();

  const handlePrevious = () => {
    if (onPrevious) {
      onPrevious();
    } else {
      goPrevious();
    }
  };

  const handleNext = () => {
    if (onNext) {
      onNext();
    } else {
      goNext();
    }
  };

  const handleStepClick = (s: number) => {
    goToStep(s + stepOffset);
  };

  return (
    <div className="fixed inset-0 bg-af-panel-2 flex items-center justify-center z-50 overflow-hidden">
      {/* Drag strip for the app's own title bar on Windows (0 high elsewhere). */}
      <div data-tauri-drag-region aria-hidden className="absolute inset-x-0 top-0 h-[var(--af-chrome-h)]" />
      <div className={cn(
        'w-full max-w-2xl h-full max-h-screen flex flex-col px-6 pb-6 pt-[calc(var(--af-chrome-h)+1.5rem)]',
        className,
      )}>
        <div className="mb-3 flex shrink-0 justify-center">
          <UiLanguagePicker compact />
        </div>
        {/* Progress Indicator with Navigation - Fixed */}
        {step && !hideProgress && (
          <div className="mb-2 relative flex-shrink-0">
            {/* Navigation Buttons */}
            {showNavigation && (
              <div className="absolute top-1/2 -translate-y-1/2 left-0 right-0 flex justify-between pointer-events-none">
                <button
                  onClick={handlePrevious}
                  aria-label={t('common.previous')}
                  disabled={!canGoPrevious || step === 1}
                  className={cn(
                    'pointer-events-auto w-8 h-8 rounded-full bg-af-panel border border-af-border shadow-sm flex items-center justify-center transition-all duration-200',
                    canGoPrevious && step !== 1
                      ? 'hover:bg-af-panel-2 hover:shadow-md hover:scale-110 text-af-text-2'
                      : 'opacity-0 cursor-not-allowed'
                  )}
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>

                <button
                  onClick={handleNext}
                  disabled={!canGoNext}
                  aria-label={step === totalSteps ? t('common.finish') : t('common.next')}
                  className={cn(
                    'pointer-events-auto w-8 h-8 rounded-full bg-af-panel border border-af-border shadow-sm flex items-center justify-center transition-all duration-200',
                    canGoNext
                      ? 'hover:bg-af-panel-2 hover:shadow-md hover:scale-110 text-af-text-2'
                      : 'opacity-0 cursor-not-allowed'
                  )}
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Progress Indicator */}
            <ProgressIndicator current={step} total={totalSteps} onStepClick={handleStepClick} />
          </div>
        )}

        {/* Header - Fixed */}
        <div className="mb-4 text-center space-y-3 flex-shrink-0">
          <h1 className="text-4xl font-semibold text-af-text animate-fade-in-up">{title}</h1>
          {description && (
            <p className="text-base text-af-text-2 max-w-md mx-auto animate-fade-in-up delay-75">
              {description}
            </p>
          )}
        </div>

        {/* Content - Scrollable */}
        <div className="flex-1 overflow-y-auto pr-2">
          <div className="space-y-6">{children}</div>
        </div>
      </div>
    </div>
  );
}
