'use client'

import { useRef, type KeyboardEvent } from 'react'
import { Check, Languages } from 'lucide-react'
import { LOCALES, useI18n } from '@/i18n'
import { isComposing } from '@/lib/keyboard'
import { cn } from '@/lib/utils'

/** Also available inside blocking dialogs, where Settings cannot be opened. */
export function UiLanguagePicker({ compact = false }: { compact?: boolean }) {
  const { locale, setLocale, saveFailed, t } = useI18n()
  const buttons = useRef<(HTMLButtonElement | null)[]>([])

  function navigate(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (event.altKey || event.ctrlKey || event.metaKey || isComposing(event)) return
    const count = LOCALES.length
    let next: number
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown': next = (index + 1) % count; break
      case 'ArrowLeft':
      case 'ArrowUp': next = (index + count - 1) % count; break
      case 'Home': next = 0; break
      case 'End': next = count - 1; break
      default: return // Space and Enter activate the native button.
    }
    event.preventDefault()
    buttons.current[next]?.focus()
    setLocale(LOCALES[next].id)
  }

  return (
    <div className={cn(!compact && 'rounded-2xl border border-af-border bg-af-panel-2/40 p-5')}>
      {!compact && <>
        <h3 className="flex items-center gap-2 text-[15px] font-semibold text-af-text">
          <Languages className="h-4 w-4 text-af-accent" aria-hidden />
          {t('settings.uiLanguageTitle')}
        </h3>
        <p className="mt-1 text-sm text-af-text-2">{t('settings.uiLanguageDescription')}</p>
      </>}
      <div
        role="radiogroup"
        aria-label={t('settings.uiLanguageTitle')}
        className={cn('flex flex-wrap items-center gap-2', !compact && 'mt-3')}
      >
        {compact && <Languages className="h-4 w-4 text-af-text-2" aria-hidden />}
        {LOCALES.map(({ id, nativeLabel }, index) => {
          const selected = id === locale
          return (
            <button
              key={id}
              ref={node => { buttons.current[index] = node }}
              type="button"
              role="radio"
              lang={id}
              tabIndex={selected ? 0 : -1}
              aria-checked={selected}
              onClick={() => setLocale(id)}
              onKeyDown={event => navigate(event, index)}
              className={cn(
                'inline-flex items-center gap-1.5 rounded-xl border px-3 text-[13px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-af-accent',
                compact ? 'py-1' : 'py-2',
                selected
                  ? 'border-af-accent/60 bg-af-accent/[0.12] text-af-text'
                  : 'border-af-border text-af-text-2 hover:border-af-border-strong hover:text-af-text',
              )}
            >
              {nativeLabel}
              <Check aria-hidden className={cn('h-3.5 w-3.5 text-af-accent', !selected && 'invisible')} />
            </button>
          )
        })}
      </div>
      {saveFailed ? (
        <p role="status" className="mt-2 text-xs text-af-text-2">
          {t('settings.uiLanguageSaveFailed')}{' '}
          <button type="button" className="underline" onClick={() => setLocale(locale)}>{t('common.retry')}</button>
        </p>
      ) : !compact && <p className="mt-2 text-xs text-af-text-3">{t('settings.uiLanguageApplied')}</p>}
    </div>
  )
}
