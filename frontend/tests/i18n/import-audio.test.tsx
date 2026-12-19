import React from 'react'
import { act, type ReactTestInstance } from 'react-test-renderer'
import { beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { renderLocalized } from './render'
import { LANGUAGES } from '../../src/constants/languages'
import { translate } from '../../src/i18n'

const file = { path: 'fixture/周会.wav', filename: '周会.wav', format: 'wav', size_bytes: 100, duration_seconds: 83 }
const whisper = 'small:test'
const parakeet = 'parakeet-tdt-0.6b-v3-int8'
const config = { selectedLanguage: 'fr', transcriptModelConfig: { provider: 'localWhisper', model: whisper } }
const meetingId = 'fixture-1'
const meetingFolderPath = 'fixture/meeting'
const storedTerms = '保留 {name} $&'
const result = { meeting_id: meetingId, segments_count: 7, duration_seconds: 83, title: '原文', language: 'zh' }
const detail = 'Native: {detail} $& 文件'
const invoke = mock(async (command: string, _args?: Record<string, unknown>) => {
  switch (command) {
    case 'api_get_post_call_transcript_config': return { provider: 'whisper', model: whisper }
    case 'api_get_vocabulary': return { meeting: storedTerms, global: '' }
    case 'whisper_get_available_models': return [{ name: whisper, size_mb: 150, status: 'Available' }]
    case 'parakeet_get_available_models': return [{ name: parakeet, size_mb: 670, status: 'Available' }]
    case 'api_save_meeting_summary_language': return { language: 'es', storage: 'metadata' }
    case 'select_and_validate_audio_command':
    case 'validate_audio_file_command': return file
    case 'start_import_audio_command':
    case 'cancel_import_command':
    case 'start_retranscription_command': return
    default: throw new Error(`Unexpected command ${command}`)
  }
})
type Handler = (event: { payload: unknown }) => Promise<void> | void
const handlers = new Map<string, Handler>()
const remove = mock((name: string) => { handlers.delete(name) })
const listen = mock(async (name: string, callback: Handler) => {
  handlers.set(name, callback)
  return () => remove(name)
})
const emit = (name: string, payload: unknown) => act(async () => { await handlers.get(name)!({ payload }) })
const router = { push: mock((_path: string) => {}) }
const sidebar = { refetchMeetings: mock(() => {}) }
const close = mock((_open: boolean) => {})
const done = mock(() => {})
const success = mock((_message: string) => {})
const error = mock((_message: string, _options: { description: string }) => {})
const warning = mock((_message: string, _options: { description: string }) => {})
const info = mock((_message: string) => {})
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
const content = ({ children }: React.PropsWithChildren) => <div>{children}</div>
mock.module('next/navigation', () => ({ useRouter: () => router }))
mock.module('sonner', () => ({ toast: { success, error, warning, info } }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen }))
mock.module('@/lib/analytics', () => ({ default: { track: async () => {}, trackError: async () => {} } }))
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => config }))
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => sidebar }))
mock.module('@/components/ui/dialog', () => ({
  Dialog: wrap, DialogContent: content, DialogTitle: wrap, DialogDescription: wrap,
  DialogHeader: wrap, DialogFooter: wrap,
}))
mock.module('@/components/ui/select', () => ({
  Select: (props: any) => <select value={props.value} onChange={props.onValueChange}>{props.children}</select>,
  SelectContent: wrap, SelectTrigger: 'span', SelectValue: () => null, SelectItem: 'option',
}))
const { ImportAudioDialog } = await import('../../src/components/ImportAudio/ImportAudioDialog')
const { RetranscribeDialog } = await import('../../src/components/MeetingDetails/RetranscribeDialog')

beforeEach(() => {
  handlers.clear()
  for (const fn of [invoke, listen, remove, router.push, sidebar.refetchMeetings, close, done, success, error, warning, info]) {
    fn.mockClear()
  }
})

async function showImport(preselected: string | null = file.path) {
  const page = renderLocalized(<ImportAudioDialog open preselectedFile={preselected} onOpenChange={close} onComplete={done} />)
  await act(async () => {})
  return page
}

async function showRetranscription() {
  const page = renderLocalized(<RetranscribeDialog open meetingId={meetingId} meetingFolderPath={meetingFolderPath}
    onOpenChange={close} onComplete={done} />)
  await act(async () => {})
  return page
}

function advanced(root: ReactTestInstance) {
  const toggle = root.findAllByType('button').find(button =>
    button.findAllByType('span').some(span => span.children.includes('Advanced Options')))
  act(() => toggle!.props.onClick())
}

const selects = (root: ReactTestInstance) => root.findAllByType('select').map(node => node.props)
const requests = (command: string) => invoke.mock.calls.filter(([name]) => name === command).map(([, args]) => args)

test('every transcription option has an English and Chinese label for the same Whisper code', () => {
  expect(LANGUAGES.map(({ code }) => code).join(' ')).toBe(
    'auto auto-translate en zh de es ru ko fr ja pt tr pl ca nl ar sv it id hi fi vi he uk el ms cs ro da hu ta no th ur hr bg lt',
  )
  for (const { code, labelKey, name } of LANGUAGES) {
    expect(labelKey).toBe(`models.languages.${code === 'auto-translate' ? 'autoTranslate' : code}`)
    expect(translate('en', labelKey)).toBe(name)
    expect(translate('zh-CN', labelKey)).toMatch(/\p{Script=Han}/u)
  }
})

test('import keeps the title and Whisper choice, applies the independent summary default once, and stays locked', async () => {
  const { root, view, button, text, change } = await showImport()
  const title = 'Meeting · 周会 {name} $&'
  view.values.set('summaryLanguageDefault', 'es')
  view.values.set('primaryLanguage', 'fr')
  advanced(root)
  expect(selects(root)[0].value).toBe('fr')
  act(() => {
    selects(root)[0].onChange('auto-translate')
    root.findByType('input').props.onChange({ target: { value: title } })
  })
  change('zh-CN')
  expect(root.findByProps({ 'aria-label': '会议标题' }).props.value).toBe(title)
  expect(text()).toContain('自动检测（翻译为英语）')
  expect(selects(root).map(select => select.value)).toEqual(['auto-translate', `whisper:${whisper}`])
  expect(requests('validate_audio_file_command')).toEqual([{ path: file.path }])
  await act(async () => button('导入').props.onClick())
  change('en')
  expect(text()).toContain('Processing audio...')
  await emit('import-progress', { stage: 'decoding', message: detail, progress_percentage: 27 })
  change('zh-CN')
  expect(text()).toContain(detail)
  expect(text()).toContain('正在导入音频…')
  const preventDefault = mock(() => {})
  root.findByType(content).props.onEscapeKeyDown({ preventDefault })
  expect(preventDefault).toHaveBeenCalledTimes(1)
  expect(close).not.toHaveBeenCalled()
  expect(requests('api_save_meeting_summary_language')).toHaveLength(0)
  expect(requests('start_import_audio_command')).toEqual([{
    sourcePath: file.path, title, language: 'auto-translate', provider: 'whisper', model: whisper,
  }])
  expect(listen.mock.calls.map(([name]) => name)).toEqual(['import-progress', 'import-complete', 'import-error'])
  expect(remove).not.toHaveBeenCalled()
  await emit('import-complete', result)
  expect(requests('api_save_meeting_summary_language')).toEqual([{ meetingId, summaryLanguage: 'es' }])
  expect(success.mock.calls).toEqual([['导入完成！已创建 7 个转写片段。']])
  expect(done).toHaveBeenCalledTimes(1)
  expect(close.mock.calls).toEqual([[false]])
  expect(router.push.mock.calls).toEqual([[`/meeting-details?id=${meetingId}`]])
  expect(sidebar.refetchMeetings).toHaveBeenCalledTimes(1)
  expect(view.values.get('primaryLanguage')).toBe('fr')
  expect(view.storage.setItem).not.toHaveBeenCalled()
})

test('Parakeet import keeps automatic detection, cancellation ignores late completion after a switch', async () => {
  const { root, button, change, text } = await showImport()
  advanced(root)
  act(() => selects(root)[1].onChange(`parakeet:${parakeet}`))
  change('zh-CN')
  expect(text()).toContain('Parakeet 不支持选择语言')
  expect(selects(root)).toHaveLength(1)
  await act(async () => button('导入').props.onClick())
  expect(requests('start_import_audio_command')).toEqual([{
    sourcePath: file.path, title: file.filename, language: null, model: parakeet, provider: 'parakeet',
  }])
  change('en')
  await act(async () => button('Cancel').props.onClick())
  change('zh-CN')
  await emit('import-complete', result)
  expect(requests('cancel_import_command')).toHaveLength(1)
  expect(info.mock.calls).toEqual([['Import cancelled']])
  expect(close.mock.calls).toEqual([[false]])
  expect(done).not.toHaveBeenCalled()
  expect(router.push).not.toHaveBeenCalled()
})

test('import separates a localized validation fallback from a literal native failure', async () => {
  const { button, change, text } = await showImport(null)
  invoke.mockRejectedValueOnce(null)
  await act(async () => button('Select Audio File').props.onClick())
  expect(text()).toContain('Failed to validate file')
  change('zh-CN')
  expect(text()).toContain('文件校验失败')
  act(() => button('再试一次').props.onClick())
  invoke.mockRejectedValueOnce(detail)
  await act(async () => button('选择音频文件').props.onClick())
  expect(error.mock.calls.at(-1)).toEqual(['导入失败', { description: detail }])
  change('en')
  expect(text()).toContain(detail)
  expect(requests('select_and_validate_audio_command')).toHaveLength(2)
  expect(requests('start_import_audio_command')).toHaveLength(0)
})

test('summary preference save failure reports that the imported meeting still exists', async () => {
  const { view, button, change } = await showImport()
  view.values.set('summaryLanguageDefault', 'es')
  await act(async () => button('Import').props.onClick())
  change('zh-CN')
  invoke.mockRejectedValueOnce(new Error('fixture'))
  const log = spyOn(console, 'warn').mockImplementation(() => {})
  try { await emit('import-complete', result) } finally { log.mockRestore() }
  expect(warning.mock.calls).toEqual([['无法应用默认摘要语言', { description: '导入的会议已保存，但未能应用默认摘要语言。' }]])
  expect(done).toHaveBeenCalledTimes(1)
  expect(view.values.get('summaryLanguageDefault')).toBe('es')
})

test('manual retranscription retains the vocabulary draft, scope, language and meeting-scoped events', async () => {
  const { root, button, change, text } = await showRetranscription()
  const vocabularyTerms = '林 {name} $&, AI'
  act(() => {
    root.findByType('textarea').props.onChange({ target: { value: vocabularyTerms } })
    selects(root)[0].onChange('zh')
  })
  act(() => selects(root)[2].onChange('global'))
  change('zh-CN')
  expect(selects(root).map(select => select.value)).toEqual(['zh', `whisper:${whisper}`, 'global'])
  expect(root.findByType('textarea').props.value).toBe(vocabularyTerms)
  expect(text()).toContain('这场及以后的会议')
  expect(text()).toContain(storedTerms)
  expect(requests('api_get_vocabulary')).toEqual([{ meetingId }])
  expect(requests('api_get_post_call_transcript_config')).toHaveLength(1)
  expect(requests('api_save_meeting_vocabulary')).toHaveLength(0)
  expect(button('开始重新转写').props.disabled).toBe(false)
  await act(async () => button('开始重新转写').props.onClick())
  change('en')
  expect(text()).toContain('Retranscribing...')
  await emit('retranscription-complete', { ...result, meeting_id: 'other' })
  expect(done).not.toHaveBeenCalled()
  await emit('retranscription-progress', { meeting_id: meetingId, stage: 'transcribing', progress_percentage: 50, message: detail })
  change('zh-CN')
  expect(text()).toContain(detail)
  expect(requests('start_retranscription_command')).toEqual([{
    meetingId, meetingFolderPath, language: 'zh', model: whisper, provider: 'whisper', vocabularyTerms, vocabularyScope: 'global',
  }])
  expect(listen).toHaveBeenCalledTimes(3)
  expect(remove).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  await emit('retranscription-complete', result)
  expect(success.mock.calls).toEqual([['重新转写完成！已生成 7 个片段。']])
  expect(done).toHaveBeenCalledTimes(1)
  expect(close.mock.calls).toEqual([[false]])
})

test('a listener failure changes language without hiding its cause or starting a task', async () => {
  listen.mockRejectedValueOnce(detail)
  const { text, change, button } = await showRetranscription()
  expect(text()).toContain(`Could not prepare retranscription events: ${detail}`)
  change('zh-CN')
  expect(text()).toContain(`无法准备重新转写事件：${detail}`)
  act(() => button('再试一次').props.onClick())
  expect(button('开始重新转写').props.disabled).toBe(true)
  expect(listen).toHaveBeenCalledTimes(1)
  expect(requests('start_retranscription_command')).toHaveLength(0)
})
