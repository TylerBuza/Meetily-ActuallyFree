import React from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { translate, useI18n } from '../../src/i18n'
import type { ModelInfo } from '../../src/lib/whisper'
import type { ParakeetModelInfo } from '../../src/lib/parakeet'
import { renderLocalized } from './render'
import { installWindow } from './window'
import { modelDownloadPercent } from '../../src/lib/model-display'

const lightning = 'parakeet-tdt-0.6b-v3-int8'
const precise = 'parakeet-tdt-0.6b-v3-fp32'
const compact = 'parakeet-tdt-0.6b-v2-int8'
const whisper = 'medium-q5_0'
const custom = 'model:原文 {model} $&'
const nativeDetail = 'Native text 原文 {error} $&'
const detail = { path: '', size_mb: 512, speed: 'Medium', accuracy: 'High', status: 'Missing' } as const
let whisperModels: ModelInfo[]
let parakeetModels: ParakeetModelInfo[]
let builtIns: ReturnType<typeof builtin>[]
function builtin(name: string, type: string) {
  return { name, display_name: `Model: ${name}`, description: nativeDetail, status: { type }, size_mb: 1536, context_size: 4096 }
}

type Notice = { description?: string; duration?: number; action?: { label: string; onClick: () => void } }
const notification = () => mock((_message: string, _options?: Notice) => {})
const toast = { success: notification(), info: notification(), error: notification() }
const selected = mock((_name: string, _language?: string) => true)
const listeners = new Map<string, (event: { payload: unknown }) => void>()
const listen = mock(async (name: string, handler: (event: { payload: unknown }) => void) => {
  listeners.set(name, handler)
  return () => listeners.delete(name)
})
const invoke = mock(async (command: string, _args?: unknown): Promise<unknown> => {
  switch (command) {
    case 'whisper_get_available_models': return whisperModels
    case 'parakeet_get_available_models': return parakeetModels
    case 'builtin_ai_list_models': return builtIns
    case 'parakeet_cancel_download': return true
    case 'whisper_init':
    case 'parakeet_init':
    case 'whisper_download_model':
    case 'parakeet_download_model':
    case 'api_save_transcript_config':
    case 'builtin_ai_download_model':
    case 'builtin_ai_cancel_download':
    case 'builtin_ai_delete_model': return
    default: throw new Error(`Unexpected command: ${command}`)
  }
})
const click = { stopPropagation: () => {} }
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
mock.module('sonner', () => ({ toast }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen }))
mock.module('framer-motion', () => ({ motion: { div: 'div', button: 'button', span: 'span' }, AnimatePresence: wrap }))
mock.module('@/components/ui/accordion', () => ({
  Accordion: wrap, AccordionItem: wrap, AccordionTrigger: wrap, AccordionContent: wrap,
}))
const { ModelManager } = await import('../../src/components/WhisperModelManager')
const { ParakeetModelManager } = await import('../../src/components/ParakeetModelManager')
const { BuiltInModelManager } = await import('../../src/components/BuiltInModelManager')
const whisperLib = await import('../../src/lib/whisper')
const parakeetLib = await import('../../src/lib/parakeet')

beforeEach(() => {
  for (const fn of [selected, listen, invoke, ...Object.values(toast)]) fn.mockClear()
  listeners.clear()
  whisperModels = [{ ...detail, name: whisper }]
  parakeetModels = [precise, lightning, compact].map(name => ({ ...detail, name, quantization: name === precise ? 'FP32' : 'Int8' }))
  builtIns = [builtin('installed', 'available'), builtin(custom, 'incomplete'), builtin('invalid', 'corrupted')]
})

async function emit(event: string, payload: unknown) {
  await act(async () => { await listeners.get(event)!({ payload }) })
}

test('typed display helpers preserve the English catalogue, technical metadata and unknown IDs', () => {
  const en = translate.bind(null, 'en')
  const zh = translate.bind(null, 'zh-CN')
  for (const [id, entry] of Object.entries(parakeetLib.MODEL_DISPLAY_CONFIG)) {
    const english = parakeetLib.getModelDisplayInfo(id, en)!
    const chinese = parakeetLib.getModelDisplayInfo(id, zh)!
    expect(english.friendlyName).toBe(entry.friendlyName)
    expect(english.tagline).toBe(entry.tagline)
    expect(chinese.friendlyName).toMatch(/\p{Script=Han}/u)
    expect(chinese.tagline).toMatch(/\p{Script=Han}/u)
    expect(chinese.tier).toBe(english.tier)
    expect(chinese.recommended).toBe(english.recommended)
    expect(parakeetLib.getModelDisplayName(id, zh)).toBe(chinese.friendlyName)
  }
  for (const raw of [custom, 'constructor', 'toString']) {
    expect(parakeetLib.getModelDisplayInfo(raw, zh)).toBeNull()
    expect(parakeetLib.getModelDisplayName(raw, zh)).toBe(raw)
  }
  expect(parakeetLib.getModelPerformanceBadge('Int8', zh)).toEqual({ label: 'Int8 量化', color: 'green' })
  for (const [id, config] of Object.entries(whisperLib.MODEL_CONFIGS)) {
    const args = [id, config.speed!, config.accuracy!] as const
    const original = whisperLib.getModelTagline(...args, en)
    expect(original).toMatch(/ • \w/)
    expect(whisperLib.getModelTagline(...args, zh)).toMatch(/\p{Script=Han} • \p{Script=Han}/u)
    expect(whisperLib.getModelTagline(...args, en)).toBe(original)
    expect(whisperLib.getModelPerformanceBadge(id, zh).color).toBe(whisperLib.getModelPerformanceBadge(id, en).color)
  }
  expect(whisperLib.getModelTagline('base-q4_0', 'Fast', 'Good', zh)).toBe('快速处理 • 质量均衡，极速')
  expect(whisperLib.getModelPerformanceBadge('tiny-q5_1', en).label).toBe('Balanced+')
})

for (const { Manager, provider, engine, modelName, event, title } of [
  { Manager: ModelManager, provider: 'localWhisper', engine: 'whisper', modelName: whisper, event: 'model-download', title: 'Medium' },
  { Manager: ParakeetModelManager, provider: 'parakeet', engine: 'parakeet', modelName: lightning, event: 'parakeet-model-download', title: '闪电' },
]) {
  test(`${engine}: changing language during discovery and transfer retains one operation and the latest selection handler`, async () => {
    let finish!: (value?: unknown) => void
    invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    function Settings() {
      const { locale } = useI18n()
      return <Manager autoSave selectedModel={modelName} onModelSelect={id => selected(id, locale)} />
    }
    const { root, change, button, text } = renderLocalized(<Settings />)
    change('zh-CN')
    expect(invoke.mock.calls).toEqual([[`${engine}_init`]])
    await act(async () => finish())
    await act(async () => {})
    expect(text()).toContain(title)
    const count = listen.mock.calls.length
    expect(count).toBe(engine === 'whisper' ? 4 : 3)
    await act(async () => { await button('下载').props.onClick(click) })
    const bar = root.findByProps({ role: 'progressbar' })
    expect(bar.props['aria-label']).toBe(`正在下载 ${title}`)
    expect(toast.info.mock.calls[0][0]).toBe(`正在下载 ${title}…`)
    await emit(`${event}-progress`, { modelName, progress: 42 })
    change('en')
    expect(root.findByProps({ role: 'progressbar' })).toBe(bar)
    expect(bar.props['aria-valuenow']).toBe(42)
    expect(bar.props['aria-label']).toBe(`Downloading ${engine === 'parakeet' ? 'Lightning' : 'Medium'}`)
    expect(button('Cancel').props['aria-label']).toContain('Cancel')
    expect(selected).not.toHaveBeenCalled()
    expect(invoke.mock.calls).toEqual([[`${engine}_init`], [`${engine}_get_available_models`], [`${engine}_download_model`, { modelName }]])
    change('zh-CN')
    await emit(`${event}-complete`, { modelName })
    expect(listen).toHaveBeenCalledTimes(count)
    expect(selected.mock.calls).toEqual([[modelName, 'zh-CN']])
    expect(invoke.mock.calls.at(-1)).toEqual(['api_save_transcript_config', { provider, model: modelName, apiKey: null }])
    if (engine === 'whisper') {
      expect(toast.success).toHaveBeenCalledWith(`${title} 已就绪`, expect.objectContaining({
        description: '模型已下载，可以开始使用', duration: 4000,
      }))
    } else {
      expect(toast.success).not.toHaveBeenCalled()
    }
    expect(text()).toContain('已选择')
    expect(root.findAllByProps({ role: 'progressbar' })).toHaveLength(0)
  })
}

test('optional Whisper events preserve post-call ownership, enum labels, snapshots and byte units', async () => {
  whisperModels = [
    { ...detail, name: whisper, status: { Downloading: { progress: 25 } } },
    { ...detail, name: 'tiny-q5_1', speed: 'Very Fast', accuracy: 'Decent', status: 'Available' },
    { ...detail, name: 'small', speed: 'Slow', accuracy: 'Good' },
    { ...detail, name: 'base', speed: 'Fast' },
  ]
  const window = installWindow()
  window.values.set('downloading-models', JSON.stringify([whisper]))
  const { root, change, text, view } = renderLocalized(<ModelManager autoSave onModelSelect={selected} />, 'en', window)
  await act(async () => {})
  expect(root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(25)
  expect(text()).toContain('128MB')
  expect(text()).toContain('Moderate speed • Professional quality, optimized')
  change('zh-CN')
  for (const label of ['高级模型', '均衡+', '高精度', '精度尚可', '精度良好', '处理较慢', '处理速度中等', '处理快速', '处理极快']) {
    expect(text()).toContain(label)
  }
  await emit('model-download-complete', { modelName: whisper, postCallManaged: true })
  await emit('model-download-error', { modelName: 'small', error: 'Model downloaded, but could not enable it: 原文', postCallManaged: true })
  change('en')
  expect(text()).toContain('Ready')
  expect(root.findAllByProps({ role: 'progressbar' })).toHaveLength(0)
  expect(toast.success).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
  expect(selected).not.toHaveBeenCalled()
  expect(invoke.mock.calls).toEqual([['whisper_init'], ['whisper_get_available_models']])
  expect(view.storage.setItem).not.toHaveBeenCalled()
})

test('unknown, malformed or out-of-range progress values cannot produce NaN or overflow the bar', () => {
  for (const value of [undefined, null, { progress: 'unknown' }, {}, NaN, Infinity, -1]) {
    expect(modelDownloadPercent(value)).toBe(0)
  }
  expect(modelDownloadPercent({ progress: 104 })).toBe(100)
  expect(modelDownloadPercent(35.3)).toBe(35.3)
})

test('Parakeet keeps legacy models hidden and resolves retry and cancellation labels at delivery', async () => {
  parakeetModels[0].status = { Downloading: { progress: 36 } }
  parakeetModels.push({ ...detail, name: custom, quantization: 'Int8', description: nativeDetail })
  const { root, text, change, button } = renderLocalized(<ParakeetModelManager onModelSelect={selected} />)
  await act(async () => {})
  expect(root.findByProps({ role: 'progressbar' }).props['aria-valuenow']).toBe(36)
  expect(root.findAllByType('h3').map(node => node.children[0])).toEqual(['Lightning', 'Precise', custom])
  change('zh-CN')
  expect(root.findAllByType('h3').map(node => node.children[0])).toEqual(['闪电', '精准', custom])
  expect(text()).toContain(nativeDetail)
  await emit('parakeet-model-download-error', { modelName: precise, error: nativeDetail })
  const [failure, options] = toast.error.mock.calls[0]
  expect(failure).toBe('无法下载 精准')
  expect(options?.description).toBe(nativeDetail)
  expect(options?.action?.label).toBe('重试')
  change('en')
  await act(async () => options!.action!.onClick())
  expect(toast.info.mock.calls[0][0]).toBe('Downloading Precise...')
  let finish!: (value: boolean) => void
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  act(() => {
    void root.findAllByType('button').find(node => node.props['aria-label'] === 'Cancel Precise download')!.props.onClick(click)
  })
  change('zh-CN')
  await act(async () => finish(true))
  expect(root.findAllByProps({ role: 'progressbar' })).toHaveLength(0)
  expect(invoke.mock.calls.slice(2)).toEqual([
    ['parakeet_download_model', { modelName: precise }], ['parakeet_cancel_download', { modelName: precise }],
  ])
  expect(selected).not.toHaveBeenCalled()
})

test('a rejected selection never becomes a save or a success notice', async () => {
  parakeetModels[1].status = 'Available'
  selected.mockReturnValueOnce(false)
  const { root, change } = renderLocalized(<ParakeetModelManager autoSave onModelSelect={selected} />)
  await act(async () => {})
  change('zh-CN')
  await act(async () => root.findAllByType('button').find(node => node.props['aria-pressed'] === false)!.props.onClick())
  expect(selected.mock.calls).toEqual([[lightning]])
  expect(toast.success).not.toHaveBeenCalled()
  expect(invoke.mock.calls).toEqual([['parakeet_init'], ['parakeet_get_available_models']])
})

test('failed discovery keeps the original diagnostic while the heading changes language', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    invoke.mockRejectedValueOnce(new Error(nativeDetail))
    const { change, text } = renderLocalized(<ModelManager />, 'zh-CN')
    await act(async () => {})
    expect(text()).toContain('无法加载模型')
    expect(text()).toContain(nativeDetail)
    expect(toast.error.mock.calls[0][0]).toBe('无法加载转写模型')
    change('en')
    expect(text()).toContain('Failed to load models')
    expect(text()).toContain(nativeDetail)
    expect(invoke.mock.calls).toEqual([['whisper_init']])
  } finally {
    log.mockRestore()
  }
})

test('a native rejection string remains literal in the Parakeet error panel and notification', async () => {
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    invoke.mockRejectedValueOnce(nativeDetail)
    const { change, text } = renderLocalized(<ParakeetModelManager />)
    await act(async () => {})
    expect(toast.error.mock.calls[0][1]?.description).toBe(nativeDetail)
    change('zh-CN')
    expect(text()).toContain('无法加载模型')
    expect(text()).toContain(nativeDetail)
    expect(invoke.mock.calls).toEqual([['parakeet_init']])
  } finally {
    log.mockRestore()
  }
})

test('built-in summaries preserve display names, file status, metrics, selection and completion ownership', async () => {
  const { button, change, text, root } = renderLocalized(<BuiltInModelManager selectedModel="installed" onModelSelect={selected} />)
  await act(async () => {})
  expect(text()).toContain('Download was interrupted.')
  expect(text()).toContain('~1.5 GiB')
  expect(text()).toContain('4,096 tokens')
  change('zh-CN')
  expect(text()).toContain('文件已损坏。请重新下载或删除。')
  expect(text()).toContain('下载已中断。继续下载可从已保存的部分文件恢复。')
  expect(text()).toContain('~1.5 GiB')
  expect(text()).toContain('4,096 个 token')
  expect(text()).toContain(nativeDetail)
  expect(text()).toContain('已选择')
  expect(invoke.mock.calls).toEqual([['builtin_ai_list_models']])
  expect(selected).not.toHaveBeenCalled()
  await act(async () => { await button('继续').props.onClick(click) })
  await emit('builtin-ai-download-progress', { model: custom, status: 'downloading', progress: 47, downloaded_mb: 47, total_mb: 100, speed_mbps: 3.2 })
  const bar = root.findByProps({ role: 'progressbar' })
  expect(bar.props['aria-label']).toBe(`正在下载 Model: ${custom}`)
  change('en')
  expect(bar.props['aria-label']).toBe(`Downloading Model: ${custom}`)
  expect(bar.props['aria-valuenow']).toBe(47)
  expect(text()).toContain('3.2')
  expect(text()).toContain('MiB/s')
  expect(invoke.mock.calls.at(-1)).toEqual(['builtin_ai_download_model', { modelName: custom }])
  change('zh-CN')
  builtIns[1] = builtin(custom, 'available')
  await act(async () => listeners.get('builtin-ai-download-progress')!({ payload: { model: custom, status: 'completed', progress: 100 } }))
  expect(toast.success).not.toHaveBeenCalled()
  expect(listen).toHaveBeenCalledTimes(1)
  expect(invoke).toHaveBeenCalledTimes(3)
  expect(selected).not.toHaveBeenCalled()
  expect(root.findAllByProps({ role: 'progressbar' })).toHaveLength(0)
  const remove = root.findAllByType('button').find(node => node.props['aria-label'] === `Delete Model: ${custom}`)!
  await act(async () => { await remove.props.onClick(click) })
  expect(invoke.mock.calls.slice(-2)).toEqual([
    ['builtin_ai_delete_model', { modelName: custom }], ['builtin_ai_list_models'],
  ])
  await act(async () => {})
})
