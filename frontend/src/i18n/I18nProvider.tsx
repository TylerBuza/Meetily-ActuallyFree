'use client'

/**
 * Interface-language provider.
 *
 * The initial render uses English so the hydrating client markup matches the
 * static export; the saved preference or device locale is applied immediately after
 * mount. Rendering `html` content in the saved language during hydration would
 * otherwise produce a mismatch, because the exported HTML is built once in
 * English.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { MessageKey } from './messages/en'
import {
  AUTO_LOCALE, DEFAULT_LOCALE,
  LOCALE_STORAGE_KEY,
  applyDocumentLocale,
  getDeviceLocale,
  getSavedLocale,
  isLocalePreference,
  saveLocale,
  type Locale,
  type LocalePreference,
} from './locales'
import { setCurrentLocale, translate } from './translate'
import type { TranslateValues } from './types'

export interface I18nContextValue {
  /** Active interface language. */
  locale: Locale
  preference: LocalePreference
  deviceLocale: Locale | null
  /** Applies immediately. The picker offers a retry if this window cannot persist it. */
  setLocale: (locale: LocalePreference) => void
  saveFailed: boolean
  t: (key: MessageKey, values?: TranslateValues) => string
}

/**
 * Components rendered without the provider (isolated tests, previews) keep
 * working in English instead of throwing.
 */
const fallbackValue: I18nContextValue = {
  locale: DEFAULT_LOCALE,
  preference: AUTO_LOCALE,
  deviceLocale: null,
  setLocale: () => undefined,
  saveFailed: false,
  t: (key, values) => translate(DEFAULT_LOCALE, key, values),
}

const I18nContext = createContext<I18nContextValue>(fallbackValue)

export function I18nProvider({ children }: { children: ReactNode }) {
  const [preference, setPreference] = useState<LocalePreference>(AUTO_LOCALE)
  const [deviceLocale, setDeviceLocale] = useState<Locale | null>(null)
  const [saveFailed, setSaveFailed] = useState(false)
  const currentPreference = useRef(preference)
  const locale = preference === AUTO_LOCALE ? deviceLocale ?? DEFAULT_LOCALE : preference

  const apply = useCallback((next: LocalePreference, failed?: boolean) => {
    const detected = getDeviceLocale()
    const effective = next === AUTO_LOCALE ? detected ?? DEFAULT_LOCALE : next
    currentPreference.current = next
    setPreference(next)
    setDeviceLocale(detected)
    if (failed !== undefined) setSaveFailed(failed)
    setCurrentLocale(effective)
    applyDocumentLocale(effective)
  }, [])

  const setLocale = useCallback(
    (next: LocalePreference) => {
      if (isLocalePreference(next)) apply(next, !saveLocale(next))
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
      apply(isLocalePreference(value) ? value : AUTO_LOCALE, false)
    }
    const onLanguageChange = () => apply(currentPreference.current)
    window.addEventListener('storage', onStorage)
    window.addEventListener('languagechange', onLanguageChange)
    apply(getSavedLocale())
    return () => {
      window.removeEventListener('storage', onStorage)
      window.removeEventListener('languagechange', onLanguageChange)
    }
  }, [apply])

  const value = useMemo<I18nContextValue>(
    () => ({
      locale,
      preference,
      deviceLocale,
      setLocale,
      saveFailed,
      t: (key, values) => translate(locale, key, values),
    }),
    [locale, preference, deviceLocale, setLocale, saveFailed],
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
