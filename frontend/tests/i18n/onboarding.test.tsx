import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, beforeEach, expect, mock, test } from 'bun:test'
import { I18nProvider, LOCALE_STORAGE_KEY, type LocalePreference } from '../../src/i18n'
import { installWindow } from './window'

const goNext = mock(() => {})
const startDownload = mock((_model: string) => {})
const startBackgroundDownloads = mock(async (_options: unknown) => {})
const setSummaryDownloaded = mock((_ready: boolean) => {})
const listeners = new Map<string, (event: { payload: unknown }) => void>()
const listen = mock(async (name: string, receive: (event: { payload: unknown }) => void) => {
  listeners.set(name, receive)
  return () => { listeners.delete(name) }
})
let platform: 'windows' | 'macos'
let step: number
const invoke = mock(async (command: string, _args?: unknown) => {
  switch (command) {
    case 'get_local_stack_status': return { sttBackend: 'cpu' }
    case 'get_cuda_reconfiguration_status':
      return { compiledBackend: 'cpu', driverState: 'query-failed', driverUpdateRequired: true }
    case 'get_audio_devices':
      return [
        { name: 'Mic A', device_type: 'Input' },
        { name: 'Mic B {device}', device_type: 'Input' },
        { name: '播放设备', device_type: 'Output' },
      ]
    case 'trigger_system_audio_permission_command': return false
    case 'trigger_microphone_permission':
    case 'start_audio_level_monitoring':
    case 'stop_audio_level_monitoring':
    case 'parakeet_retry_download':
    case 'builtin_ai_download_model':
    case 'set_check_updates_on_launch': return
    default: throw new Error(`Unexpected command: ${command}`)
  }
})
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen }))
mock.module('@tauri-apps/plugin-os', () => ({ platform: () => platform }))
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => platform }))
mock.module('@/hooks/usePermissionCheck', () => ({ MACOS_SYSTEM_AUDIO_VERIFIED_KEY: 'verified' }))
mock.module('@/contexts/OnboardingContext', () => ({
  useOnboarding: () => ({
    currentStep: step, goNext, startBackgroundDownloads, selectedSummaryModel: 'qwen3.5:4b',
    parakeetDownloaded: false, summaryModelDownloaded: false, setSummaryModelDownloaded: setSummaryDownloaded,
  }),
}))
mock.module('@/contexts/OptionalModelDownloadsContext', () => ({
  useOptionalModelDownloads: () => ({
    jobs: { whisper: { status: 'idle' }, nemotron: { status: 'idle' } }, startDownload,
  }),
}))
const Wrap = ({ children }: { children: React.ReactNode }) => <>{children}</>
const Select = ({ children }: { children: React.ReactNode }) => <div>{children}</div>
mock.module('@/components/ui/select', () => ({
  Select, SelectTrigger: (props: React.ComponentProps<'button'>) => <button {...props} role="combobox" />,
  SelectValue: Wrap, SelectItem: (props: React.ComponentProps<'div'>) => <div {...props} role="option" />, SelectContent: Wrap,
}))
mock.module('@/components/ui/tooltip', () => ({
  Tooltip: Wrap, TooltipContent: Wrap, TooltipProvider: Wrap, TooltipTrigger: Wrap,
}))
mock.module('@/components/ui/checkbox', () => ({ Checkbox: (props: any) => <input {...props} type="checkbox" /> }))
const { OnboardingFlow } = await import('../../src/components/onboarding/OnboardingFlow')

let view: ReturnType<typeof installWindow>
let root: ReactTestRenderer
const text = () => JSON.stringify(root.toJSON())
const picker = () => root.root.findAllByType(Select)[0]
const choose = (lang: LocalePreference) => act(() => picker().props.onValueChange(lang))
const button = (label: string) => root.root.findAllByType('button').find(node => node.children.includes(label))!
async function mount(number: number) {
  step = number
  await act(async () => {
    root = create(<I18nProvider><OnboardingFlow onComplete={() => {}} /></I18nProvider>)
  })
}
beforeEach(() => {
  platform = 'windows'
  view = installWindow()
  for (const fn of [goNext, startDownload, startBackgroundDownloads, setSummaryDownloaded, invoke, listen]) fn.mockClear()
})
afterEach(async () => {
  await act(async () => root?.unmount())
  expect(listeners.size).toBe(0)
})

test('a first launch offers all four language choices and switching preserves the update choice', async () => {
  await mount(1)
  expect(text()).toContain('Welcome to Meetily')
  expect(text()).toContain('Detected automatically')
  expect(picker().props.value).toBe('auto')
  expect(root.root.findAllByProps({ role: 'option' }).map(option => option.props.value))
    .toEqual(['en', 'zh-CN', 'ja', 'auto'])
  for (const label of ['English', '简体中文', '日本語', 'Auto (system language)']) expect(text()).toContain(label)
  expect(button('Get Started').props.disabled).toBe(true)
  expect(view.storage.setItem).not.toHaveBeenCalled()
  expect(text()).toContain('Cloud providers are optional.')
  expect(text()).toContain('Even with local models, assistants can send approved content to other services.')
  choose('zh-CN')
  expect(text()).toContain('欢迎使用 Meetily')
  expect(text()).toContain('云服务商')
  expect(text()).toContain('你授权的助手客户端')
  expect(text()).toContain('不会发送任何分析或使用数据')
  expect(button('开始使用').props.disabled).toBe(true)
  expect(text()).toContain('用时不到 3 分钟')
  act(() => button('否，我自己检查').props.onClick())
  choose('ja')
  expect(text()).toContain('Meetily へようこそ')
  expect(text()).toContain('アクセスを許可された内容を外部サービス')
  expect(text()).toContain('分析データや利用状況は送信されません')
  expect(text()).toContain('所要時間は 3 分未満です')
  expect(button('いいえ、手動で確認する').props['aria-pressed']).toBe(true)
  expect(button('はじめる').props.disabled).toBe(false)
  choose('auto')
  expect(text()).toContain('Detected automatically')
  choose('en')
  expect(button("No, I'll check manually").props['aria-pressed']).toBe(true)
  expect(goNext).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => button('Get Started').props.onClick())
  expect(invoke.mock.calls).toEqual([['set_check_updates_on_launch', { enabled: false }]])
  expect(goNext).toHaveBeenCalledTimes(1)
})

test('on a Japanese device the dropdown identifies Auto and can override and restore it without leaving Welcome', async () => {
  view.changeDevice(['zh-Hant-TW', 'ja-JP', 'en-US'])
  await mount(1)
  expect(text()).toContain('Meetily へようこそ')
  expect(text()).toContain('自動検出')
  expect(picker().props.value).toBe('auto')
  expect(view.values.has(LOCALE_STORAGE_KEY)).toBe(false)
  choose('en')
  expect(text()).toContain('Selected manually')
  expect(view.values.get(LOCALE_STORAGE_KEY)).toBe('en')
  choose('auto')
  expect(text()).toContain('Meetily へようこそ')
  expect(view.values.get(LOCALE_STORAGE_KEY)).toBe('auto')
  expect(button('はじめる').props.disabled).toBe(true)
  expect(goNext).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalled()
})

test('setup retains optional model choices and the full driver warning across a live change', async () => {
  await mount(2)
  act(() => root.root.findAllByType('input')[1].props.onCheckedChange(true))
  choose('zh-CN')
  expect(text()).toContain('第 1 步：下载转写引擎')
  expect(text()).toContain('第 2 步：下载摘要引擎')
  expect(text()).toContain('无法验证 CUDA 支持')
  expect(text()).toContain('在重新运行安装程序前，当前后端将保持选中。')
  expect(text()).toContain('可选升级')
  choose('ja')
  expect(text()).toContain('初期設定の概要')
  expect(text()).toContain('追加機能（任意）')
  expect(text()).toContain('CUDA に対応しているか確認できませんでした')
  expect(text()).toContain('現在の方式が使われます')
  expect(root.root.findAllByType('input').map(node => node.props.checked)).toEqual([false, true])
  expect(invoke.mock.calls).toEqual([['get_local_stack_status'], ['get_cuda_reconfiguration_status']])
  expect(startDownload).not.toHaveBeenCalled()
  act(() => button('次へ進む').props.onClick())
  expect(startDownload.mock.calls).toEqual([['nemotron']])
  expect(goNext).toHaveBeenCalledTimes(1)
})

test('changing the retry headings leaves download requests, listeners and retry targets intact', async () => {
  await mount(3)
  const modelName = 'parakeet-tdt-0.6b-v3-int8'
  act(() => {
    listeners.get('parakeet-model-download-error')!({ payload: { modelName, error: 'fixture A' } })
    listeners.get('builtin-ai-download-progress')!({ payload: { model: 'qwen3.5:4b', status: 'error', error: 'fixture B' } })
  })
  choose('zh-CN')
  expect(text()).toContain('第 1 步：转写引擎')
  expect(text()).toContain('第 2 步：摘要引擎')
  expect(text()).toContain('fixture A')
  expect(text()).toContain('fixture B')
  choose('ja')
  expect(text()).toContain('準備中')
  expect(text()).toContain('文字起こしエンジン')
  expect(text()).toContain('ダウンロードエラー')
  expect(listen).toHaveBeenCalledTimes(4)
  expect(startBackgroundDownloads.mock.calls).toEqual([[{ includeParakeet: true, includeSummary: false }]])
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => button('再試行').props.onClick())
  choose('en')
  await act(async () => button('Try Again').props.onClick())
  expect(invoke.mock.calls).toEqual([
    ['parakeet_retry_download', { modelName }],
    ['builtin_ai_download_model', { modelName: 'qwen3.5:4b' }],
  ])
  expect(listen).toHaveBeenCalledTimes(4)
})

test('language changes and composing Enter preserve the exact display-name draft', async () => {
  view.values.set(LOCALE_STORAGE_KEY, 'zh-CN')
  await mount(4)
  const input = () => root.root.findByType('input').props
  const name = 'You · 周 {name} $&'
  expect(input().placeholder).toBe('你的名字')
  act(() => input().onChange({ target: { value: name } }))
  act(() => input().onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } }))
  choose('ja')
  expect(input().placeholder).toBe('お名前')
  expect(text()).toContain('（自分）')
  expect(input().value).toBe(name)
  expect(goNext).not.toHaveBeenCalled()
  expect(view.values.has('meetily_user_name')).toBe(false)
  act(() => button('続ける').props.onClick())
  expect(view.values.get('meetily_user_name')).toBe(name)
  expect(goNext).toHaveBeenCalledTimes(1)
})

test('live switching keeps the selected microphone, audio levels and monitor subscription', async () => {
  await mount(5)
  const mic = () => root.root.findAllByType(Select)[1].props
  await act(async () => mic().onValueChange('Mic B {device}'))
  act(() => listeners.get('audio-levels')!({ payload: { levels: [{ device_type: 'input', rms_level: 0.1 }] } }))
  expect(invoke.mock.calls.at(-1)).toEqual(['start_audio_level_monitoring', { deviceNames: ['Mic B {device}', '播放设备'] }])
  const before = invoke.mock.calls.length
  choose('zh-CN')
  expect(text()).toContain('正在监听 · Mic B {device}')
  expect(text()).toContain('已听到你的声音')
  expect(mic().value).toBe('Mic B {device}')
  choose('ja')
  expect(text()).toContain('音声を確認中 · Mic B {device}')
  expect(text()).toContain('声を検出しました')
  expect(button('続ける')).toBeDefined()
  choose('en')
  expect(text()).toContain('Listening · Mic B {device}')
  expect(invoke).toHaveBeenCalledTimes(before)
  expect(listen).toHaveBeenCalledTimes(1)
  expect(goNext).not.toHaveBeenCalled()
})

test('macOS missing audio warning updates without another permission request', async () => {
  platform = 'macos'
  const verified = mock(() => {})
  Object.defineProperty(window, 'sessionStorage', { value: { setItem: verified } })
  await mount(5)
  expect(text()).toContain('System audio was not detected.')
  const before = invoke.mock.calls.length
  choose('zh-CN')
  expect(text()).toContain('未检测到系统音频')
  expect(text()).toContain('请授予音频采集权限')
  choose('ja')
  expect(text()).toContain('システム音声を検出できませんでした')
  expect(text()).toContain('オーディオ収録を許可して')
  expect(verified).toHaveBeenCalledWith('verified', 'false')
  expect(verified).toHaveBeenCalledTimes(1)
  expect(invoke).toHaveBeenCalledTimes(before)
})
