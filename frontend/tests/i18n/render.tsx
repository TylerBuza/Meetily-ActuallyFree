import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach } from 'bun:test'
import { I18nProvider, LOCALE_STORAGE_KEY, setCurrentLocale, type Locale } from '../../src/i18n'
import { installWindow } from './window'

let root: ReactTestRenderer | undefined
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  setCurrentLocale('en')
})

/** Simulate the language changing in another window while a dialog has focus. */
export function renderLocalized(children: React.ReactNode, initial: Locale = 'en') {
  const view = installWindow()
  view.values.set(LOCALE_STORAGE_KEY, initial)
  act(() => { root = create(<I18nProvider>{children}</I18nProvider>) })
  const renderer = root!
  return {
    root: renderer.root,
    text: () => JSON.stringify(renderer.toJSON()),
    button: (label: string) => renderer.root.findAllByType('button').find(node => node.children.includes(label))!,
    change: (locale: Locale) => {
      view.values.set(LOCALE_STORAGE_KEY, locale)
      act(() => view.notify(locale))
    },
    view,
  }
}
