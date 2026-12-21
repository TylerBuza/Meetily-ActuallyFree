/**
 * Locale registry and persistence.
 *
 * The interface language is a display preference only: it does not change the
 * transcription language, the summary output language, or date handling in
 * saved data. It is stored in `localStorage`, which WebView2 keeps per app
 * origin, so it survives restarts and is shared by the compact recorder window.
 */

export const LOCALES = [
  { id: 'en', label: 'English', nativeLabel: 'English' },
  { id: 'zh-CN', label: 'Chinese (Simplified)', nativeLabel: '简体中文' },
  { id: 'ja', label: 'Japanese', nativeLabel: '日本語' },
] as const

export type Locale = (typeof LOCALES)[number]['id']
export const AUTO_LOCALE = 'auto'
export type LocalePreference = Locale | typeof AUTO_LOCALE

/** Static markup and unsupported device languages use English. */
export const DEFAULT_LOCALE: Locale = 'en'

export const LOCALE_STORAGE_KEY = 'meetily_ui_locale'

export function isLocale(value: unknown): value is Locale {
  return typeof value === 'string' && LOCALES.some((locale) => locale.id === value)
}

export function isLocalePreference(value: unknown): value is LocalePreference {
  return value === AUTO_LOCALE || isLocale(value)
}

/** Match the first supported WebView preference, skipping unsupported tags. */
export function detectLocale(languages: readonly string[]): Locale | null {
  for (const tag of languages) {
    try {
      const { language, script, region } = new Intl.Locale(tag)
      if (language === 'en' || language === 'ja') return language
      // An explicit script takes precedence over region. Never map Hant to Hans.
      if (language === 'zh' && (script ? script === 'Hans' : !region || region === 'CN' || region === 'SG')) {
        return 'zh-CN'
      }
    } catch {
      // A malformed preference must not hide the next supported language.
    }
  }
  return null
}

export function getDeviceLocale(): Locale | null {
  if (typeof window === 'undefined' || !window.navigator) return null
  const { languages, language } = window.navigator
  return detectLocale(languages?.length ? languages : [language])
}

/** Existing explicit choices stay valid; absent or invalid entries follow the device. */
export function getSavedLocale(): LocalePreference {
  if (typeof window === 'undefined') return AUTO_LOCALE
  try {
    const saved = window.localStorage.getItem(LOCALE_STORAGE_KEY)
    return isLocalePreference(saved) ? saved : AUTO_LOCALE
  } catch {
    return AUTO_LOCALE
  }
}

/** A failed write leaves the language usable in this window. */
export function saveLocale(locale: LocalePreference): boolean {
  if (typeof window === 'undefined' || !isLocalePreference(locale)) return false
  try {
    window.localStorage.setItem(LOCALE_STORAGE_KEY, locale)
    return true
  } catch {
    return false
  }
}

/** Keeps the document language in sync for screen readers and browser hints. */
export function applyDocumentLocale(locale: Locale): void {
  if (typeof document === 'undefined') return
  document.documentElement.lang = locale
  if (locale === DEFAULT_LOCALE) {
    document.documentElement.removeAttribute('data-locale')
  } else {
    document.documentElement.setAttribute('data-locale', locale)
  }
}

export function localeNativeLabel(locale: Locale): string {
  return LOCALES.find((entry) => entry.id === locale)?.nativeLabel ?? locale
}
