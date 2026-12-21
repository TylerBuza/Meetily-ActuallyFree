import { mock } from 'bun:test'
import { LOCALE_STORAGE_KEY } from '../../src/i18n/locales'

/** One synthetic WebView per test. Other windows change the shared store
 * before the browser delivers a storage event, possibly out of order. */
export function installWindow() {
  const values = new Map<string, string>()
  const storage = {
    getItem: mock((key: string) => values.get(key) ?? null),
    setItem: mock((key: string, value: string) => { values.set(key, value) }),
    removeItem: (key: string) => { values.delete(key) },
  }
  const attributes = new Map<string, string>()
  const html = {
    lang: 'en',
    setAttribute: (key: string, value: string) => { attributes.set(key, value) },
    removeAttribute: (key: string) => { attributes.delete(key) },
  }
  const navigator = { languages: ['en-US'], language: 'en-US' }
  const view = Object.assign(new EventTarget(), { localStorage: storage, navigator, setTimeout, clearTimeout })
  Object.defineProperties(globalThis, {
    window: { value: view, configurable: true },
    localStorage: { value: storage, configurable: true },
    document: { value: Object.assign(new EventTarget(), { documentElement: html }), configurable: true },
  })
  function notify(newValue: string | null, key: string | null = LOCALE_STORAGE_KEY, storageArea: object = storage) {
    view.dispatchEvent(Object.assign(new Event('storage'), { key, newValue, storageArea }))
  }
  function changeDevice(languages: string[], language = languages[0] ?? '') {
    Object.assign(navigator, { languages, language })
    view.dispatchEvent(new Event('languagechange'))
  }
  return { storage, values, attributes, html, notify, changeDevice }
}
