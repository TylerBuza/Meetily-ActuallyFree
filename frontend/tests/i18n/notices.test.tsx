import React, { useState } from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, test } from 'bun:test'
import type { UpdateInfo } from '../../src/services/updateService'
import type { CudaReconfigurationStatus } from '../../src/lib/transcription-acceleration'
import { useI18n } from '../../src/i18n'
import { renderLocalized } from './render'

// Retain the message nodes as Sonner does. A second notification is observable
// separately from the original notice rendering in a different language.
let display: (node: React.ReactNode) => void
function NoticeHost() {
  const [node, setNode] = useState<React.ReactNode>()
  display = setNode
  return <>{node}</>
}
type Options = {
  id?: string
  duration: number
  description?: React.ReactNode
  action?: { label: React.ReactNode; onClick: () => void }
}
const info = mock((node: React.ReactNode, _options: Options) => { display(node); return 'notice-1' })
const warning = mock((node: React.ReactNode, options: Options) => {
  if (options.action) display(<>{node}{options.description}<button onClick={options.action.onClick}>{options.action.label}</button></>)
})
const success = mock((_message: string, _options: Options) => {})
const dismiss = mock((_id: string) => {})
const dialog = (_props: { open: boolean; updateInfo: UpdateInfo | null }) => null
const release: UpdateInfo = { available: true, currentVersion: '0', version: '1.2.3 {version} $&', body: 'Release 原文' }
let platform: string
let finishProbe: (status: Partial<CudaReconfigurationStatus>) => void
const invoke = mock(async (command: string, _args?: unknown) => {
  if (command === 'get_check_updates_on_launch') return false
  if (command === 'get_cuda_reconfiguration_status') return new Promise(resolve => { finishProbe = resolve })
  if (command === 'open_external_url') return
  throw new Error(`Unexpected ${command}`)
})
const check = mock(async (_force: boolean) => release)
const events = new Map<string, (event: { payload: unknown }) => void>()
const listen = mock(async (name: string, handler: (event: { payload: unknown }) => void) => {
  events.set(name, handler)
  return () => events.delete(name)
})
mock.module('sonner', () => ({ toast: { info, warning, success, dismiss } }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen }))
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => platform }))
mock.module('@/components/UpdateDialog', () => ({ UpdateDialog: dialog }))
mock.module('@/services/updateService', () => ({
  updateService: { checkForUpdates: check, wasCheckedRecently: () => false },
}))
const { UpdateCheckProvider, useUpdateCheckContext } = await import('../../src/components/UpdateCheckProvider')
const { showUpdateNotification } = await import('../../src/components/UpdateNotification')
const { useModalState } = await import('../../src/hooks/useModalState')

beforeEach(() => {
  platform = 'windows'
  events.clear()
  for (const fn of [invoke, info, warning, success, dismiss, check, listen]) fn.mockClear()
})

function updates(onboardingCompleted = true) {
  let status!: ReturnType<typeof useUpdateCheckContext>
  function Capture() {
    status = useUpdateCheckContext()
    return null
  }
  const page = renderLocalized(
    <><UpdateCheckProvider onboardingCompleted={onboardingCompleted}><Capture /></UpdateCheckProvider><NoticeHost /></>,
  )
  return { ...page, status: () => status, dialogState: () => page.root.findByType(dialog).props }
}

test('CUDA setup notice uses the current language while open without another probe or external action', async () => {
  const { root, change, text } = updates()
  const url = 'https://example.invalid/test-setup'
  change('zh-CN')
  await act(async () => finishProbe({ compiledBackend: 'Vulkan {backend} $&', reconfigurationRequired: true, setupDownloadUrl: url }))
  expect(text()).toContain('NVIDIA CUDA 已就绪')
  expect(text()).toContain('请重新运行 Meetily 安装程序，将 Vulkan {backend} $& 版本替换为 CUDA 版本。')
  expect(text()).toContain('下载安装程序')
  const button = root.findByType('button')
  change('en')
  expect(root.findByType('button')).toBe(button)
  expect(text()).toContain('NVIDIA CUDA is ready')
  expect(text()).toContain('Download setup')
  expect(warning).toHaveBeenCalledTimes(1)
  expect(warning.mock.calls[0][1]).toMatchObject({ id: 'cuda-reconfiguration-status', duration: 30000 })
  expect(check).not.toHaveBeenCalled()
  expect(invoke.mock.calls).toEqual([['get_check_updates_on_launch'], ['get_cuda_reconfiguration_status']])
  act(() => button.props.onClick())
  expect(invoke.mock.calls.at(-1)).toEqual(['open_external_url', { url }])
})

test('the driver warning keeps its own action and the same lifetime across a switch', async () => {
  const { root, change, text } = updates()
  await act(async () => finishProbe({ driverUpdateRequired: true }))
  expect(text()).toContain('NVIDIA driver update recommended')
  change('zh-CN')
  expect(text()).toContain('建议更新 NVIDIA 驱动')
  expect(text()).toContain('获取驱动')
  expect(warning).toHaveBeenCalledTimes(1)
  expect(invoke).toHaveBeenCalledTimes(2)
  act(() => root.findByType('button').props.onClick())
  expect(invoke.mock.calls.at(-1)).toEqual(['open_external_url', { url: 'https://www.nvidia.com/Download/index.aspx' }])
})

test('a single pending update check and its retained notice keep the release and wait for View Details', async () => {
  let finish!: (info: UpdateInfo) => void
  check.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const { root, change, text, status, dialogState } = updates(false)
  act(() => { void status().checkForUpdates(true) })
  change('zh-CN')
  expect(status().isChecking).toBe(true)
  await act(async () => finish(release))
  expect(text()).toContain(`版本 ${release.version} 现已可用`)
  expect(text()).toContain('查看详情')
  expect(dialogState().open).toBe(false)
  change('en')
  expect(text()).toContain(`Version ${release.version} is now available`)
  expect(text()).toContain('View Details')
  expect(dialogState().open).toBe(false)
  expect(check.mock.calls).toEqual([[true]])
  expect(invoke.mock.calls).toEqual([['get_check_updates_on_launch']])
  expect(info).toHaveBeenCalledTimes(1)
  expect(info.mock.calls[0][1].duration).toBe(10000)
  expect(dismiss).not.toHaveBeenCalled()
  const stopPropagation = mock(() => {})
  act(() => root.findByType('button').props.onClick({ stopPropagation }))
  expect(stopPropagation).toHaveBeenCalledTimes(1)
  expect(dismiss.mock.calls).toEqual([['notice-1']])
  expect(dialogState().open).toBe(true)
  expect(dialogState().updateInfo).toBe(release)
})

test('a versionless notice can use the registered callback and omits an incomplete version line', () => {
  const { root, change, text, dialogState } = updates(false)
  act(() => showUpdateNotification({ available: true, currentVersion: 'test' }))
  change('zh-CN')
  expect(text()).toContain('有可用更新')
  expect(text()).not.toContain('版本')
  act(() => root.findByType('button').props.onClick({ stopPropagation: () => {} }))
  expect(dialogState().open).toBe(true)
  expect(check).not.toHaveBeenCalled()
})

test('macOS still bypasses the startup preference, tray update and CUDA paths', async () => {
  platform = 'macos'
  const { change, status, dialogState } = updates()
  change('zh-CN')
  act(() => { window.dispatchEvent(new Event('check-updates-from-tray')) })
  await act(async () => status().checkForUpdates(true))
  expect(invoke).not.toHaveBeenCalled()
  expect(check).not.toHaveBeenCalled()
  expect(info).not.toHaveBeenCalled()
  expect(dialogState().open).toBe(false)
})

test('transcription notices preserve raw diagnostics, listeners, matched model and close delay', async () => {
  const config = { provider: 'localWhisper' as const, model: 'model:1' }
  let state!: ReturnType<typeof useModalState>
  function Modals() {
    useI18n()
    state = useModalState(config)
    return null
  }
  const { change } = renderLocalized(<Modals />)
  await act(async () => {})
  const raw = 'Native: Speaker 0 {text} $& 原文'
  act(() => events.get('transcription-error')!({ payload: { userMessage: raw, actionable: true } }))
  change('zh-CN')
  expect(state.modals.modelSelector).toBe(true)
  expect(state.messages.modelSelector).toBe(raw)
  act(() => events.get('transcription-warning')!({ payload: raw }))
  expect(warning.mock.calls).toEqual([['部分语音无法转写', {
    id: 'transcription-warning', description: raw, duration: 5000,
  }]])
  act(() => events.get('model-download-complete')!({ payload: { modelName: 'other' } }))
  expect(success).not.toHaveBeenCalled()
  const timeout = globalThis.setTimeout
  const timers: { fn: () => void; delay: number }[] = []
  try {
    globalThis.setTimeout = ((fn: () => void, delay: number) => timers.push({ fn, delay })) as typeof setTimeout
    events.get('model-download-complete')!({ payload: { modelName: 'model:1' } })
  } finally {
    globalThis.setTimeout = timeout
  }
  expect(success.mock.calls).toEqual([['模型已就绪！正在关闭窗口…', { duration: 1500 }]])
  change('en')
  expect(listen).toHaveBeenCalledTimes(4)
  expect(state.modals.modelSelector).toBe(true)
  expect(timers.map(t => t.delay)).toEqual([1500])
  act(() => timers[0].fn())
  expect(state.modals.modelSelector).toBe(false)
  expect(state.messages.modelSelector).toBe('')
})
