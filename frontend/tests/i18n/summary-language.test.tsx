import React from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, test } from 'bun:test'
import { LOCALE_STORAGE_KEY, translate, useI18n } from '../../src/i18n'
import { labelForCode, LANGUAGE_OPTIONS, normaliseLanguageCode } from '../../src/lib/summary-languages'
import { UiLanguagePicker } from '../../src/components/settings/UiLanguagePicker'
import { renderLocalized } from './render'
import { installWindow } from './window'

const templates = [
  { id: 'standard_meeting', name: 'Standard Meeting Notes', description: 'General', isDefault: true, isCustom: false },
  { id: 'custom_09', name: 'You · 客户 {template} $&', description: 'Leave this alone.', isDefault: false, isCustom: true },
]
const invoke = mock(async (command: string, _args?: unknown) => {
  if (command === 'api_list_templates') return templates
  if (command === 'api_save_meeting_summary_language') return { storage: 'metadata' }
  throw new Error(`Unexpected command: ${command}`)
})
const success = mock((_message: string) => {})
const track = mock((_feature: string) => {})
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('sonner', () => ({ toast: { success } }))
mock.module('@/lib/analytics', () => ({ default: { trackFeatureUsed: track } }))
// Keep the settings owner and the actual picker. Only the Radix portal is simulated.
const popover = ({ open, children }: React.PropsWithChildren<{ open: boolean; onOpenChange: (open: boolean) => void }>) =>
  <>{open ? children : React.Children.toArray(children)[0]}</>
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
const content = ({ children }: React.PropsWithChildren<{ onEscapeKeyDown: (event: KeyboardEvent) => void }>) => <>{children}</>
mock.module('@/components/ui/popover', () => ({ Popover: popover, PopoverTrigger: wrap, PopoverContent: content, floatingSurface: '' }))

const { LanguagePickerPopover } = await import('../../src/components/LanguagePickerPopover')
const { SummaryLanguageSettings } = await import('../../src/components/SummaryLanguageSettings')
const { useTemplates } = await import('../../src/hooks/meeting-details/useTemplates')
const { saveMeetingSummaryLanguage } = await import('../../src/lib/summary-language-preferences')

beforeEach(() => {
  for (const fn of [invoke, success, track]) fn.mockClear()
})

function preferences() {
  const view = installWindow()
  view.values.set('summaryLanguageDefault', 'zh_TW')
  view.values.set('summaryLanguageRecents', '["zh_TW","en-GB","fr"]')
  view.values.set('summaryLanguageFallback:m:1', 'ja')
  view.values.set('primaryLanguage', 'es')
  return view
}

test('every summary output code has an independent label and unchanged normalization', () => {
  expect(LANGUAGE_OPTIONS.map(option => option.code).join(' ')).toBe(
    'en zh zh-tw de es ru ko fr ja pt it nl pl ar hi ta tr vi th id sv cs da fi el he hu no ro uk',
  )
  const zh = translate.bind(null, 'zh-CN')
  for (const { code, label, labelKey } of LANGUAGE_OPTIONS) {
    expect(labelForCode(code)).toBe(label)
    expect(translate('en', labelKey)).toBe(label)
    expect(labelForCode(code, zh)).toMatch(/\p{Script=Han}/u)
    expect(normaliseLanguageCode(code.toUpperCase())).toBe(code)
  }
  expect(labelForCode('zh', zh)).toBe('中文')
  expect(labelForCode('zh-tw', zh)).toBe('繁体中文')
  expect(labelForCode('unlisted {code} $&', zh)).toBe('unlisted {code} $&')
  expect(normaliseLanguageCode('auto-translate')).toBeNull()
})

test('local and external interface changes leave pinned, recent, per-meeting and Whisper preferences untouched', () => {
  const view = preferences()
  const before = [...view.values]
  const { root, change, text } = renderLocalized(<><UiLanguagePicker /><SummaryLanguageSettings /></>, 'en', view)
  const pin = root.findByProps({ 'aria-label': 'Unpin Traditional Chinese as default' })
  const radios = root.findAllByProps({ role: 'radio' })
  act(() => radios[1].props.onClick())
  expect(text()).toContain('摘要语言')
  expect(text()).toContain('默认：繁体中文')
  expect(pin.props['aria-label']).toBe('取消将 繁体中文 设为默认')
  expect(pin.props['aria-pressed']).toBe(true)
  expect(view.storage.setItem.mock.calls).toEqual([[LOCALE_STORAGE_KEY, 'zh-CN']])
  change('en')
  expect(pin.props.title).toBe('Click to unset as default')
  expect([...view.values].filter(([key]) => key !== LOCALE_STORAGE_KEY)).toEqual(before)
  expect(invoke).not.toHaveBeenCalled()
  act(() => root.findByProps({ 'aria-label': 'Pin French as default' }).props.onClick())
  change('zh-CN')
  expect(view.values.get('summaryLanguageDefault')).toBe('fr')
  expect(text()).toContain('默认：法语')
  act(() => root.findByProps({ 'aria-label': '移除 法语' }).props.onClick())
  expect(view.values.has('summaryLanguageDefault')).toBe(false)
  expect(view.values.get('summaryLanguageRecents')).toBe('["zh-tw","en"]')
  expect(view.values.get(LOCALE_STORAGE_KEY)).toBe('zh-CN')
})

test('Settings search stays open through translation and IME Escape, adding a code only on selection', () => {
  const view = preferences()
  const { root, change, text } = renderLocalized(<SummaryLanguageSettings />, 'en', view)
  const open = () => act(() => root.findByType(popover).props.onOpenChange(true))
  open()
  const input = root.findByType('input')
  const options = () => root.findByProps({ role: 'dialog' }).findAllByType('button')
  expect(options()).toHaveLength(30)
  act(() => input.props.onChange({ target: { value: '  JAPANESE ' } }))
  change('zh-CN')
  expect(input.props.value).toBe('  JAPANESE ')
  expect(input.props['aria-label']).toBe('搜索语言')
  expect(options()).toHaveLength(1)
  expect(text()).toContain('日语')
  for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', ...flags })
    act(() => {
      root.findByType(content).props.onEscapeKeyDown(event)
      document.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(root.findByType('input')).toBe(input)
  }
  act(() => input.props.onChange({ target: { value: '自动' } }))
  expect(text()).toContain('无匹配结果')
  act(() => { document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' })) })
  expect(root.findAllByType('input')).toHaveLength(0)
  expect(view.storage.setItem).not.toHaveBeenCalled()
  open()
  act(() => root.findByType('input').props.onChange({ target: { value: '日语' } }))
  change('en')
  expect(text()).toContain('Japanese')
  act(() => options()[0].props.onClick())
  expect(view.storage.setItem.mock.calls).toEqual([['summaryLanguageRecents', '["ja","zh-tw","en","fr"]']])
  expect(view.values.get('summaryLanguageDefault')).toBe('zh_TW')
  expect(root.findAllByType('input')).toHaveLength(0)
  expect(invoke).not.toHaveBeenCalled()
})

test('meeting options use original codes, recents stay unique and automatic output passes null', async () => {
  const view = preferences()
  const close = mock(() => {})
  function MeetingPicker() {
    const { t } = useI18n()
    return <LanguagePickerPopover value="zh-tw" autoSubtitle={t('meeting.autoLanguageSubtitle')}
      onChange={code => saveMeetingSummaryLanguage('m:1', code)} onClose={close} />
  }
  const { root, change, text } = renderLocalized(<MeetingPicker />, 'zh-CN', view)
  const options = () => root.findAllByType('button')
  const filter = (value: string) => act(() => root.findByType('input').props.onChange({ target: { value } }))
  expect(text()).toContain('最近使用')
  expect(text()).toContain('使用转写内容的主要语言')
  expect(options()).toHaveLength(31)
  expect(options()[0].props['aria-pressed']).toBe(true)
  filter('繁体')
  change('en')
  expect(options()).toHaveLength(1)
  expect(text()).toContain('Traditional Chinese')
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => { await options()[0].props.onClick() })
  filter('Chinese')
  change('zh-CN')
  expect(options()).toHaveLength(2)
  await act(async () => { await options()[1].props.onClick() })
  filter('自动')
  change('en')
  expect(text()).toContain("Uses the transcript's main language")
  expect(options()).toHaveLength(1)
  await act(async () => { await options()[0].props.onClick() })
  expect(invoke.mock.calls).toEqual(['zh-tw', 'zh', null].map(summaryLanguage =>
    ['api_save_meeting_summary_language', { meetingId: 'm:1', summaryLanguage }]))
  expect(view.storage.setItem).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})

test('a retained template handler uses the current locale and the exact template name without reloading', async () => {
  let state!: ReturnType<typeof useTemplates>
  function Templates() {
    useI18n()
    state = useTemplates('meeting-01')
    return null
  }
  const { change } = renderLocalized(<Templates />)
  await act(async () => {})
  const choose = state.handleTemplateSelection
  change('zh-CN')
  expect(state.availableTemplates).toEqual(templates)
  expect(state.selectedTemplate).toBe('standard_meeting')
  expect(state.templateOverride).toBeNull()
  act(() => choose(templates[1].id, templates[1].name))
  change('en')
  expect(state.handleTemplateSelection).toBe(choose)
  expect(state.selectedTemplate).toBe(templates[1].id)
  expect(state.templateOverride).toBe(templates[1].id)
  change('zh-CN')
  change('en')
  act(() => choose(templates[0].id, templates[0].name))
  expect(state.selectedTemplate).toBe(templates[0].id)
  expect(state.templateOverride).toBeNull()
  expect(success.mock.calls).toEqual([[`本次会议将使用“${templates[1].name}”模板`], [`Using “${templates[0].name}” for this meeting`]])
  expect(track).not.toHaveBeenCalled()
  expect(invoke.mock.calls).toEqual([['api_list_templates']])
})
