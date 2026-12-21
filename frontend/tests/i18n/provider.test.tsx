import React, { useEffect, useState } from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import {
  I18nProvider, LOCALE_STORAGE_KEY, getCurrentLocale, getSavedLocale,
  setCurrentLocale, tNow, useI18n, type Locale, type LocalePreference,
} from '../../src/i18n'
import { UiLanguagePicker } from '../../src/components/settings/UiLanguagePicker'
import { installWindow } from './window'

let view: ReturnType<typeof installWindow>
let root: ReactTestRenderer
let active: ReturnType<typeof useI18n>
const mountTask = mock(() => {})
const unmountTask = mock(() => {})
const focused = mock((_id: string) => {})
const rendered: Locale[] = []

function Draft() {
  active = useI18n()
  rendered.push(active.locale)
  const [draft, edit] = useState('')
  useEffect(() => { mountTask(); return () => unmountTask() }, [])
  return <input placeholder={active.t('common.save')} value={draft} onChange={e => edit(e.target.value)} />
}

function mount() {
  act(() => {
    root = create(<I18nProvider><UiLanguagePicker /><Draft /></I18nProvider>, {
      createNodeMock: node => ({ focus: () => focused(node.props.value) }),
    })
  })
}

const radio = (value: LocalePreference) => root.root.findByProps({ role: 'radio', value })
const choose = (value: LocalePreference) => act(() => radio(value).props.onClick())
function keyDown(key: string, flags: { altKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; keyCode?: number; nativeEvent?: { isComposing: boolean } } = {}) {
  const preventDefault = mock(() => {})
  act(() => radio(active.preference).props.onKeyDown({ key, ...flags, preventDefault }))
  return preventDefault
}

beforeEach(() => {
  view = installWindow()
  rendered.length = 0
  for (const fn of [mountTask, unmountTask, focused]) fn.mockClear()
})
afterEach(() => {
  act(() => root?.unmount())
  setCurrentLocale('en')
})

test('static English markup hydrates the saved choice and remains reversible after reload', () => {
  view.values.set(LOCALE_STORAGE_KEY, 'zh-CN')
  mount()
  expect(rendered[0]).toBe('en')
  expect(active.locale).toBe('zh-CN')
  expect(view.html.lang).toBe('zh-CN')
  expect(view.attributes.get('data-locale')).toBe('zh-CN')
  expect(tNow('common.save')).toBe('保存')
  expect(view.storage.setItem).not.toHaveBeenCalled()
  choose('en')
  expect(view.html.lang).toBe('en')
  expect(view.attributes.has('data-locale')).toBe(false)
  expect(getSavedLocale()).toBe('en')
  act(() => root.unmount())
  mount()
  expect(active.locale).toBe('en')
  choose('zh-CN')
  act(() => root.unmount())
  mount()
  expect(active.locale).toBe('zh-CN')
  expect(view.storage.setItem.mock.calls).toEqual([[LOCALE_STORAGE_KEY, 'en'], [LOCALE_STORAGE_KEY, 'zh-CN']])
})

test('unknown or inaccessible preferences follow the device without writing a default', () => {
  view.values.set(LOCALE_STORAGE_KEY, 'zh')
  view.changeDevice(['fr-FR', 'ja-JP'])
  setCurrentLocale('zh-CN')
  mount()
  expect(active.locale).toBe('ja')
  expect(getCurrentLocale()).toBe('ja')
  expect(view.values.get(LOCALE_STORAGE_KEY)).toBe('zh')
  act(() => active.setLocale('fr' as Locale))
  expect(active.locale).toBe('ja')
  expect(view.storage.setItem).not.toHaveBeenCalled()
  act(() => root.unmount())
  Object.defineProperty(window, 'localStorage', { get: () => { throw new Error('storage blocked') } })
  mount()
  expect(active.locale).toBe('ja')
  choose('zh-CN')
  expect(active.locale).toBe('zh-CN')
  expect(active.saveFailed).toBe(true)
  expect(root.root.findByProps({ role: 'status' }).children[0]).toContain('无法保存界面语言')
})

test('quota failure keeps a usable selection and failed writes can be retried', () => {
  view.values.set(LOCALE_STORAGE_KEY, 'zh-CN')
  view.storage.setItem.mockImplementationOnce(() => { throw new Error('full') })
  mount()
  choose('en')
  expect(tNow('common.save')).toBe('Save')
  expect(view.html.lang).toBe('en')
  expect(getSavedLocale()).toBe('zh-CN')
  const status = root.root.findByProps({ role: 'status' })
  expect(status.children[0]).toContain('only to this window')
  act(() => status.findByType('button').props.onClick())
  expect(getSavedLocale()).toBe('en')
  expect(root.root.findAllByProps({ role: 'status' })).toHaveLength(0)
})

test('one tab stop, native labels and keyboard navigation select and focus together', () => {
  mount()
  expect(radio('zh-CN').children[0]).toBe('简体中文')
  expect(radio('en').children[0]).toBe('English')
  expect(radio('ja').children[0]).toBe('日本語')
  expect(radio('auto').props.tabIndex).toBe(0)
  for (const [key, target] of [
    ['ArrowLeft', 'ja'], ['ArrowRight', 'auto'], ['ArrowDown', 'en'],
    ['ArrowUp', 'auto'], ['End', 'auto'], ['Home', 'en'],
  ] as const) {
    expect(keyDown(key)).toHaveBeenCalledTimes(1)
    expect(active.preference).toBe(target)
    expect(focused.mock.calls.at(-1)).toEqual([target])
    expect(radio(target).props['aria-checked']).toBe(true)
    expect(radio(target).props.tabIndex).toBe(0)
    expect(radio(target === 'en' ? 'zh-CN' : 'en').props.tabIndex).toBe(-1)
  }
  for (const key of ['Tab', ' ', 'Enter', 'Escape']) expect(keyDown(key)).not.toHaveBeenCalled()
  for (const flags of [
    { altKey: true }, { ctrlKey: true }, { metaKey: true }, { nativeEvent: { isComposing: true } },
    { nativeEvent: { isComposing: false }, keyCode: 229 },
  ]) expect(keyDown('ArrowLeft', flags)).not.toHaveBeenCalled()
  expect(focused).toHaveBeenCalledTimes(6)
  expect(view.storage.setItem).toHaveBeenCalledTimes(6)
})

test('explicit overrides survive restart; Auto follows the device and updates other windows without writing back', () => {
  view.changeDevice(['zh-Hant-TW', 'ja-JP', 'en-US'])
  mount()
  expect(rendered).toEqual(['en', 'ja'])
  expect(active.preference).toBe('auto')
  expect(view.html.lang).toBe('ja')
  expect(view.storage.setItem).not.toHaveBeenCalled()
  choose('en')
  act(() => view.changeDevice(['zh-SG']))
  expect(active.locale).toBe('en')
  act(() => root.unmount())
  mount()
  expect(active.preference).toBe('en')
  choose('auto')
  expect(active.locale).toBe('zh-CN')
  expect(view.values.get(LOCALE_STORAGE_KEY)).toBe('auto')
  act(() => root.unmount())
  view.changeDevice([], 'ja-JP')
  mount()
  expect(active.locale).toBe('ja')
  act(() => view.changeDevice(['zh-TW', 'de-DE']))
  expect(active.deviceLocale).toBeNull()
  expect(active.locale).toBe('en')
  view.values.set(LOCALE_STORAGE_KEY, 'ja')
  act(() => view.notify('ja'))
  expect(active.preference).toBe('ja')
  view.values.delete(LOCALE_STORAGE_KEY)
  act(() => view.notify(null))
  expect(active.preference).toBe('auto')
  expect(active.locale).toBe('en')
  expect(view.storage.setItem.mock.calls).toEqual([[LOCALE_STORAGE_KEY, 'en'], [LOCALE_STORAGE_KEY, 'auto']])
})

test('a failed Auto reset retries Auto itself, even if the detected language changes', () => {
  view.values.set(LOCALE_STORAGE_KEY, 'en')
  view.changeDevice(['ja'])
  mount()
  view.storage.setItem.mockImplementationOnce(() => { throw new Error('full') })
  choose('auto')
  expect(active.locale).toBe('ja')
  expect(getSavedLocale()).toBe('en')
  act(() => view.changeDevice(['zh-Hans-HK']))
  expect(active.locale).toBe('zh-CN')
  expect(active.saveFailed).toBe(true)
  act(() => root.root.findByProps({ role: 'status' }).findByType('button').props.onClick())
  expect(getSavedLocale()).toBe('auto')
  expect(view.storage.setItem.mock.calls).toEqual([[LOCALE_STORAGE_KEY, 'auto'], [LOCALE_STORAGE_KEY, 'auto']])
  expect(active.saveFailed).toBe(false)
})

test('a failed storage event read keeps the local draft and choice until the store is readable again', () => {
  mount()
  choose('zh-CN')
  const draft = root.root.findByType('input')
  act(() => draft.props.onChange({ target: { value: '保留 {draft}' } }))
  view.values.set(LOCALE_STORAGE_KEY, 'en')
  view.storage.getItem.mockImplementationOnce(() => { throw new Error('blocked') })
  act(() => view.notify('en'))
  expect(active.locale).toBe('zh-CN')
  expect(view.html.lang).toBe('zh-CN')
  expect(tNow('common.save')).toBe('保存')
  act(() => view.notify('en'))
  expect(active.locale).toBe('en')
  expect(root.root.findByType('input')).toBe(draft)
  expect(draft.props.value).toBe('保留 {draft}')
  expect(view.storage.setItem.mock.calls).toEqual([[LOCALE_STORAGE_KEY, 'zh-CN']])
})

test('live translations and event callbacks preserve mounted tasks, drafts and independent settings', () => {
  const draft = 'Meeting · 小林 (You) {name} $&\nSpeaker 2: exact text'
  view.values.set('primaryLanguage', 'auto-translate')
  view.values.set('summaryLanguageDefault', 'fr')
  view.values.set('summaryLanguageRecents', '["ja","en"]')
  view.values.set('meetily_user_name', '小林')
  const before = Array.from(view.values)
  mount()
  const input = () => root.root.findByType('input').props
  act(() => input().onChange({ target: { value: draft } }))
  const onCompletion = () => tNow('common.save')
  choose('zh-CN')
  expect(onCompletion()).toBe('保存')
  expect(input().placeholder).toBe('保存')
  expect(input().value).toBe(draft)
  choose('en')
  expect(input().value).toBe(draft)
  expect(onCompletion()).toBe('Save')
  expect(mountTask).toHaveBeenCalledTimes(1)
  expect(unmountTask).not.toHaveBeenCalled()
  expect(Array.from(view.values)).toEqual([...before, [LOCALE_STORAGE_KEY, 'en']])
  expect(view.storage.getItem.mock.calls).toEqual([[LOCALE_STORAGE_KEY]])
})

test('other windows follow the latest stored value, deletion and clear, without writeback', () => {
  mount()
  view.values.set(LOCALE_STORAGE_KEY, 'zh-CN')
  act(() => view.notify('zh-CN', 'primaryLanguage'))
  act(() => view.notify('zh-CN', LOCALE_STORAGE_KEY, {}))
  expect(active.locale).toBe('en')
  act(() => view.notify('en')) // Older queued event.
  expect(active.locale).toBe('zh-CN')
  expect(view.html.lang).toBe('zh-CN')
  view.values.delete(LOCALE_STORAGE_KEY)
  act(() => view.notify(null))
  expect(active.locale).toBe('en')
  view.values.set(LOCALE_STORAGE_KEY, 'zh-CN')
  act(() => view.notify('zh-CN'))
  view.values.clear()
  act(() => view.notify(null, null))
  expect(active.locale).toBe('en')
  expect(view.storage.setItem).not.toHaveBeenCalled()
  act(() => root.unmount())
  view.values.set(LOCALE_STORAGE_KEY, 'zh-CN')
  view.notify('zh-CN')
  expect(getCurrentLocale()).toBe('en')
})
