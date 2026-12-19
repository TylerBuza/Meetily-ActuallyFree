'use client'

/**
 * Interface-language provider.
 *
 * The initial render uses English so the hydrating client markup matches the
 * static export; the saved preference is applied in an effect immediately after
 * mount. Rendering `html` content in the saved language during hydration would
 * otherwise produce a mismatch, because the exported HTML is built once in
 * English.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { MessageKey } from './messages/en'
import {
  DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  applyDocumentLocale,
  getSavedLocale,
  isLocale,
  saveLocale,
  type Locale,
} from './locales'
import { setCurrentLocale, translate } from './translate'
import type { TranslateValues } from './types'

export interface I18nContextValue {
  /** Active interface language. */
  locale: Locale
  /** Applies immediately. The picker offers a retry if this window cannot persist it. */
  setLocale: (locale: Locale) => void
  saveFailed: boolean
  t: (key: MessageKey, values?: TranslateValues) => string
}

/**
 * Components rendered without the provider (isolated tests, previews) keep
 * working in English instead of throwing.
 */
const fallbackValue: I18nContextValue = {
  locale: DEFAULT_LOCALE,
  setLocale: () => undefined,
  saveFailed: false,
  t: (key, values) => translate(DEFAULT_LOCALE, key, values),
}

const I18nContext = createContext<I18nContextValue>(fallbackValue)

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(DEFAULT_LOCALE)
  const [saveFailed, setSaveFailed] = useState(false)

  const apply = useCallback((next: Locale, failed = false) => {
    setLocaleState(next)
    setSaveFailed(failed)
    setCurrentLocale(next)
    applyDocumentLocale(next)
  }, [])

  const setLocale = useCallback(
    (next: Locale) => {
      if (isLocale(next)) apply(next, !saveLocale(next))
    },
    [apply],
  )

  useEffect(() => {
    if (typeof window === 'undefined') return
    // A clear has a null key. A queued event can also predate this window's
    // last choice, so consult the current local store and never echo a write.
    const onStorage = (event: StorageEvent) => {
      if (event.key !== LOCALE_STORAGE_KEY && event.key !== null) return
      let value = event.newValue
      if (event.storageArea) {
        try {
          if (event.storageArea !== window.localStorage) return
          value = event.storageArea.getItem(LOCALE_STORAGE_KEY)
        } catch {
          // Retain the in-memory choice while storage is unavailable.
          return
        }
      }
      apply(isLocale(value) ? value : DEFAULT_LOCALE)
    }
    window.addEventListener('storage', onStorage)
    apply(getSavedLocale())
    return () => window.removeEventListener('storage', onStorage)
  }, [apply])

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      setLocale,
      saveFailed,
      t: (key, values) => translate(locale, key, values),
    }),
    [locale, setLocale, saveFailed],
  )

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>
}

/** Access the active language and its `t()` function. */
export function useI18n(): I18nContextValue {
  return useContext(I18nContext)
}

/** For React nodes retained by a host such as Sonner. An open notice can
 * change language without reissuing it, resetting its timer or replacing actions. */
export function I18nText({ id, values }: { id: MessageKey; values?: TranslateValues }) {
  return <>{useI18n().t(id, values)}</>
}
