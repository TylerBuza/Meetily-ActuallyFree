import React, { useState } from 'react'
import { act, type ReactTestInstance } from 'react-test-renderer'
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test'
import type { ModelConfig } from '../../src/components/ModelSettingsModal'
import type { ClaudeCliStatus } from '../../src/lib/claude-cli'
import { renderLocalized } from './render'
import { installWindow } from './window'

const literal = 'Example 原文 {model} $&'
const model = 'claude-sonnet-4-5-20250929'
const endpoint = 'https://fixture.invalid/v1'
const detected = {
  installed: true, version: 'fixture 1.2.3', path: 'C:/测试/claude.exe', api_key_env_detected: true,
  auth: { loggedIn: true, email: 'fixture@example.invalid', subscriptionType: 'Max', orgName: literal },
}
function pending<T>() {
  let resolve!: (result: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// The modal and CLI panel are real. Every command, including status probes,
// subscription tests and link opens, terminates at this fixture.
const replies = new Map<string, unknown>()
const invoke = mock(async (command: string, _args?: unknown): Promise<unknown> => {
  if (!replies.has(command)) throw new Error(`Unexpected command: ${command}`)
  return replies.get(command)
})
const listeners = new Map<string, (event: { payload: unknown }) => void>()
const listen = mock(async (name: string, handler: (event: { payload: unknown }) => void) => {
  listeners.set(name, handler)
  return () => listeners.delete(name)
})
const save = mock((_config: ModelConfig) => {})
const emit = mock(async (_name: string, _config: ModelConfig) => {})
const toggle = mock((_checked: boolean) => {})
const toast = { info: mock(() => {}), error: mock((_text: string) => {}), success: mock((_text: string) => {}) }
mock.module('sonner', () => ({ toast }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen, emit }))
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({}) }))
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => ({ isAutoSummary: false, toggleIsAutoSummary: toggle }) }))
mock.module('@/components/ui/switch', () => ({
  Switch: ({ checked, onCheckedChange, ...props }: { checked: boolean; onCheckedChange: (checked: boolean) => void }) =>
    <button role="switch" aria-checked={checked} onClick={() => onCheckedChange(!checked)} {...props} />,
}))
mock.module('@/components/BuiltInModelManager', () => ({ BuiltInModelManager: () => null }))
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
const select = ({ children }: React.PropsWithChildren<{ value: string; onValueChange: (value: string) => void }>) => <>{children}</>
const option = ({ children }: React.PropsWithChildren<{ value: string }>) => <>{children}</>
const popover = ({ open, children }: React.PropsWithChildren<{ open: boolean; onOpenChange: (value: boolean) => void }>) =>
  <>{open ? children : React.Children.toArray(children)[0]}</>
const content = ({ children }: React.PropsWithChildren<{ onEscapeKeyDown: (event: KeyboardEvent) => void }>) => <>{children}</>
const commandInput = (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} data-search="models" />
mock.module('@/components/ui/select', () => ({
  Select: select, SelectContent: wrap, SelectItem: option, SelectTrigger: wrap, SelectValue: wrap,
}))
mock.module('@/components/ui/popover', () => ({ Popover: popover, PopoverTrigger: wrap, PopoverContent: content, floatingSurface: '' }))
mock.module('@/components/ui/command', () => ({
  Command: wrap, CommandEmpty: wrap, CommandGroup: wrap, CommandInput: commandInput, CommandItem: option, CommandList: wrap,
}))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: wrap }))
const { ModelSettingsModal } = await import('../../src/components/ModelSettingsModal')
const { SummaryModelSettings } = await import('../../src/components/SummaryModelSettings')
const { OllamaDownloadProvider } = await import('../../src/contexts/OllamaDownloadContext')
const { claudeCliBlockingReason } = await import('../../src/lib/claude-cli')

let restore: () => void
beforeEach(() => {
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const error = spyOn(console, 'error').mockImplementation(() => {})
  restore = () => { log.mockRestore(); error.mockRestore() }
  for (const fn of [invoke, listen, save, emit, toggle, ...Object.values(toast)]) fn.mockClear()
  listeners.clear()
  replies.clear()
  replies.set('api_get_auto_generate_setting', false)
})
afterEach(() => restore())

function ProviderForm({ initial }: { initial: ModelConfig }) {
  const [config, setConfig] = useState(initial)
  return <OllamaDownloadProvider>
    <ModelSettingsModal skipInitialFetch modelConfig={config} setModelConfig={setConfig} onSave={save} />
  </OllamaDownloadProvider>
}
function renderForm(config: Partial<ModelConfig> & Pick<ModelConfig, 'provider'>) {
  const view = installWindow()
  view.values.set('providerModelMap', JSON.stringify({ groq: 'gemma2-9b-it' }))
  view.values.set('primaryLanguage', 'ja')
  view.values.set('summaryLanguageDefault', 'zh-tw')
  const form = renderLocalized(<ProviderForm initial={{ model: '', whisperModel: 'medium-q5_0', ...config }} />, 'en', view)
  return {
    ...form,
    input: (id: string) => form.root.findAllByType('input').find(field => field.props.id === id)!,
    action: (label: string) => form.root.findAllByType('button').find(button =>
      button.props['aria-label'] === label || button.children.includes(label) ||
      button.findAllByType('span').some(span => span.children.includes(label)),
    )!,
  }
}
function edit(field: ReactTestInstance, value: string) {
  act(() => field.props.onChange({ target: { value } }))
}
const settle = async () => { await act(async () => {}) }

test('CLI status, billing disclosure, editable path and the explicit test call survive live switches', async () => {
  const probe = pending<ClaudeCliStatus>()
  const trial = pending<{ status: string; message: string }>()
  replies.set('claude_cli_get_status', probe.promise)
  replies.set('claude_cli_test_connection', trial.promise)
  const { input, change, action, text, view } = renderForm({ provider: 'claude-cli', model: 'sonnet' })
  const path = input('claude-cli-path')
  expect(text()).toContain('can send meeting content to Claude')
  expect(action('Test summary call').props.disabled).toBe(true)
  expect(action('Save').props.disabled).toBe(true)
  edit(path, ' C:/目录/claude.exe ')
  change('zh-CN')
  expect(text()).toContain('正在查找 Claude Code CLI')
  expect(text()).toContain('可能会将会议内容发送给 Claude')
  expect(action('测试摘要调用').props.title).toBe('正在检查 Claude Code CLI…')
  expect(input('claude-cli-path')).toBe(path)
  expect(path.props.value).toBe(' C:/目录/claude.exe ')
  expect(path.props.placeholder).toContain('自动查找')
  expect(invoke.mock.calls.filter(([name]) => name.startsWith('claude_'))).toEqual([['claude_cli_get_status', { path: null }]])
  await act(async () => probe.resolve(detected))
  for (const value of ['已找到 fixture 1.2.3', detected.path, detected.auth.email, 'Max 套餐', literal, 'ANTHROPIC_API_KEY', '按 token 计费']) {
    expect(text()).toContain(value)
  }
  expect(action('保存').props.disabled).toBe(false)
  expect(action('测试摘要调用').props.title).toContain('API 费用')
  expect(invoke).toHaveBeenCalledTimes(2)
  expect(view.storage.setItem).not.toHaveBeenCalled()
  act(() => { void action('测试摘要调用').props.onClick() })
  expect(action('测试中…').props.disabled).toBe(true)
  change('en')
  expect(action('Testing…').props.disabled).toBe(true)
  expect(text()).toContain('billed per token')
  expect(invoke.mock.calls.at(-1)).toEqual(['claude_cli_test_connection', { path: 'C:/目录/claude.exe', model: 'sonnet' }])
  await act(async () => trial.resolve({ status: 'success', message: literal }))
  change('zh-CN')
  expect(text().split(literal)).toHaveLength(3)
  expect(invoke).toHaveBeenCalledTimes(3)
  expect(listen).toHaveBeenCalledTimes(3)
  await act(async () => { await action('保存').props.onClick() })
  expect(save.mock.calls[0][0]).toMatchObject({ provider: 'claude-cli', model: 'sonnet', claudeCliPath: 'C:/目录/claude.exe' })
  expect(view.values.get('primaryLanguage')).toBe('ja')
  expect(view.values.get('summaryLanguageDefault')).toBe('zh-tw')
})

test('missing and signed-out CLI keep both actions blocked and preserve the install target and diagnostic', async () => {
  const missing = { installed: false, api_key_env_detected: false }
  replies.set('claude_cli_get_status', missing)
  replies.set('open_external_url', undefined)
  const { change, action, text } = renderForm({ provider: 'claude-cli', model: 'opus' })
  await settle()
  expect(text()).toContain('Claude Code CLI not found.')
  change('zh-CN')
  expect(claudeCliBlockingReason(missing)).toBe('未找到 Claude Code CLI。')
  expect(action('测试摘要调用').props.title).toBe('未找到 Claude Code CLI。')
  expect(action('保存').props.disabled).toBe(true)
  await act(async () => { await action('安装 Claude Code').props.onClick() })
  expect(invoke.mock.calls.at(-1)).toEqual(['open_external_url', { url: 'https://claude.com/claude-code' }])
  replies.set('claude_cli_get_status', { ...missing, error: literal })
  await act(async () => { await action('重新检查').props.onClick() })
  expect(action('测试摘要调用').props.title).toBe(literal)
  replies.set('claude_cli_get_status', { ...missing, installed: true, auth: { loggedIn: false } })
  await act(async () => { await action('重新检查').props.onClick() })
  expect(text()).toContain('已找到 Claude Code CLI')
  expect(text()).toContain('请在终端运行')
  expect(text()).toContain('claude auth login')
  expect(action('测试摘要调用').props.disabled).toBe(true)
  expect(action('保存').props.disabled).toBe(true)
  change('en')
  expect(action('Test summary call').props.title).toContain('not signed in')
  expect(invoke.mock.calls.map(([name]) => name)).not.toContain('claude_cli_test_connection')
  expect(save).not.toHaveBeenCalled()
})

test('custom server drafts, advanced options and test feedback change language without saving or retrying', async () => {
  const trial = pending<{ message: string }>()
  replies.set('api_test_custom_openai_connection', trial.promise)
  replies.set('api_save_custom_openai_config', undefined)
  const { input, action, change, text, view } = renderForm({ provider: 'custom-openai' })
  await settle()
  expect(action('Test Connection').props.disabled).toBe(true)
  expect(action('Save').props.disabled).toBe(true)
  act(() => action('Advanced Options').props.onClick())
  const fields = {
    'custom-endpoint': ` ${endpoint} `, 'custom-model': ` ${literal} `, 'custom-api-key': ' fixture-only ',
    'custom-max-tokens': '6100', 'custom-temperature': '0.7', 'custom-top-p': '0.9',
  }
  for (const [id, value] of Object.entries(fields)) edit(input(id), value)
  const field = input('custom-model')
  act(() => { void action('Test Connection').props.onClick() })
  change('zh-CN')
  expect(action('高级选项').props['aria-expanded']).toBe(true)
  expect(input('custom-model')).toBe(field)
  expect(input('custom-api-key').props.type).toBe('password')
  for (const [id, value] of Object.entries(fields)) expect(input(id).props.value).toBe(value)
  expect(text()).toContain('最大 Token 数')
  expect(action('正在测试连接…').props.disabled).toBe(true)
  const values = { endpoint, model: literal, apiKey: 'fixture-only' }
  expect(invoke.mock.calls).toEqual([['api_get_auto_generate_setting'], ['api_test_custom_openai_connection', values]])
  expect(save).not.toHaveBeenCalled()
  expect(view.storage.setItem).not.toHaveBeenCalled()
  await act(async () => trial.resolve({ message: '' }))
  expect(toast.success.mock.calls).toEqual([['连接成功！']])
  change('en')
  expect(action('Save').props.disabled).toBe(false)
  await act(async () => { await action('Save').props.onClick() })
  expect(invoke.mock.calls.at(-1)).toEqual(['api_save_custom_openai_config', { ...values, maxTokens: 6100, temperature: 0.7, topP: 0.9 }])
  expect(save.mock.calls[0][0]).toMatchObject({ provider: 'custom-openai', customOpenAIEndpoint: endpoint, model: literal, maxTokens: 6100 })
  expect(JSON.parse(view.values.get('providerModelMap')!)).toEqual({ groq: 'gemma2-9b-it', 'custom-openai': literal })
})

test('Claude limits, provider IDs, locked input and IME guards stay independent of language', async () => {
  const loading = pending<{ id: string }[]>()
  replies.set('get_anthropic_models', loading.promise)
  const { root, input, action, text, change, view } = renderForm({ provider: 'claude', model, apiKey: 'fixture-only' })
  const key = input('summary-api-key')
  const limit = input('summary-max-tokens')
  expect(key.props.type).toBe('password')
  expect(key.props.disabled).toBe(true)
  expect(limit.props.max).toBe(64000)
  edit(limit, '64001')
  act(() => root.findByType(popover).props.onOpenChange(true))
  const search = root.findByProps({ 'data-search': 'models' })
  expect(search.props.placeholder).toBe('Search models...')
  change('zh-CN')
  expect(root.findByProps({ 'data-search': 'models' })).toBe(search)
  expect(search.props.placeholder).toBe('搜索模型…')
  expect(text()).toContain('正在加载模型')
  expect(text()).toContain('64,000')
  expect(text()).toContain('可能增加 API 用量')
  expect(root.findByType(select).findAllByType(option).map(item => item.props.value)).toEqual([
    'builtin-ai', 'claude', 'claude-cli', 'custom-openai', 'groq', 'ollama', 'openai', 'openrouter',
  ])
  expect(input('summary-api-key')).toBe(key)
  expect(key.props.disabled).toBe(true)
  expect(key.props.type).toBe('password')
  expect(action('解锁以编辑').props.title).toBe('解锁以编辑')
  expect(limit.props.value).toBe('64001')
  await act(async () => { await action('保存').props.onClick() })
  expect(toast.error.mock.calls[0][0]).toContain('1 到 64,000 之间的整数')
  expect(save).not.toHaveBeenCalled()
  expect(view.storage.setItem).not.toHaveBeenCalled()
  for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
    const stopPropagation = mock(() => {})
    const preventDefault = mock(() => {})
    search.props.onKeyDown({ key: 'Enter', stopPropagation, ...flags })
    root.findByType(content).props.onEscapeKeyDown({ key: 'Escape', preventDefault, ...flags })
    expect(stopPropagation).toHaveBeenCalledTimes(1)
    expect(preventDefault).toHaveBeenCalledTimes(1)
  }
  await act(async () => loading.resolve([{ id: model }, { id: literal }]))
  expect(root.findByType(content).findAllByType(option).map(item => item.props.value)).toEqual([model, literal])
  act(() => action('解锁以编辑').props.onClick())
  change('en')
  expect(action('Lock to prevent editing').props.title).toBe('Lock to prevent editing')
  expect(key.props.disabled).toBe(false)
  expect(key.props.type).toBe('password')
  expect(invoke.mock.calls).toEqual([['api_get_auto_generate_setting'], ['get_anthropic_models', { apiKey: 'fixture-only' }]])
  edit(limit, '32000')
  await act(async () => { await action('Save').props.onClick() })
  expect(save.mock.calls[0][0]).toMatchObject({ model, provider: 'claude', summaryMaxTokens: 32000 })
})

test('Ollama retains a search, validates an endpoint and waits for the same fetch across languages', async () => {
  const catalog = [{ name: literal, id: '1', size: '2.1 GB' }, { name: 'other', id: '2', size: '3 GB' }]
  replies.set('get_ollama_models', catalog)
  const { root, text, action, change, view } = renderForm({ provider: 'ollama', model: literal })
  await settle()
  const search = root.findAllByType('input').find(node => node.props.placeholder === 'Search models...')!
  for (const query of ['loaded', '已加载']) {
    edit(search, query)
    change(query === 'loaded' ? 'zh-CN' : 'en')
    expect(search.props.value).toBe(query)
    expect(root.findAllByType('b').map(b => b.children[0])).toEqual([literal])
  }
  edit(search, '{query} $&')
  change('zh-CN')
  expect(text()).toContain('未找到与“{query} $&”匹配的模型')
  act(() => action('自定义端点（可选）').props.onClick())
  const url = root.findAllByType('input').find(field => field.props.type === 'url')!
  edit(url, 'not-a-url')
  expect(action('保存').props.disabled).toBe(true)
  await act(async () => { await action('获取模型').props.onClick() })
  expect(toast.error.mock.calls[0][0]).toContain('Ollama 端点 URL 无效')
  expect(invoke.mock.calls).toEqual([['api_get_auto_generate_setting'], ['get_ollama_models', { endpoint: null }]])
  edit(url, ` ${endpoint} `)
  const second = pending<typeof catalog>()
  replies.set('get_ollama_models', second.promise)
  act(() => { void action('获取模型').props.onClick() })
  expect(action('正在获取…').props.disabled).toBe(true)
  change('en')
  expect(url.props.value).toBe(` ${endpoint} `)
  expect(action('Fetching...').props.disabled).toBe(true)
  expect(invoke.mock.calls.at(-1)).toEqual(['get_ollama_models', { endpoint }])
  await act(async () => second.resolve(catalog))
  expect(action('Save').props.disabled).toBe(false)
  expect(invoke).toHaveBeenCalledTimes(3)
  expect(listen).toHaveBeenCalledTimes(3)
  expect(view.storage.setItem).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

test('stalled Ollama transfer uses the same progress event and prevents a duplicate pull', async () => {
  replies.set('get_ollama_models', [])
  const { root, change, action } = renderForm({ provider: 'ollama', model: 'gemma3:1b' })
  await settle()
  act(() => listeners.get('ollama-model-download-progress')!({ payload: { modelName: 'gemma3:1b', progress: 39 } }))
  const bar = root.findByProps({ role: 'progressbar' })
  expect(bar.props['aria-label']).toBe('Downloading gemma3:1b')
  change('zh-CN')
  expect(bar.props['aria-label']).toBe('正在下载 gemma3:1b')
  expect(bar.props['aria-valuenow']).toBe(39)
  expect(action('正在下载 gemma3:1b…').props.disabled).toBe(true)
  expect(invoke.mock.calls).toEqual([['api_get_auto_generate_setting'], ['get_ollama_models', { endpoint: null }]])
  expect(listen).toHaveBeenCalledTimes(3)
  expect(save).not.toHaveBeenCalled()
})

function settings() {
  const view = installWindow()
  view.values.set('summaryLanguageDefault', 'zh-tw')
  view.values.set('summaryLanguageRecents', '["zh-tw","en"]')
  replies.set('get_ollama_models', [])
  replies.set('api_get_summary_timeout', { minutes: 15 })
  replies.set('api_list_templates', [{ id: 'literal-id', name: literal, isDefault: true, isCustom: false, description: 'Notes' }])
  return renderLocalized(<OllamaDownloadProvider><SummaryModelSettings /></OllamaDownloadProvider>, 'en', view)
}

test('the summary settings panel does not refetch, toggle automatic summaries or save a timeout draft on a switch', async () => {
  const read = pending<ModelConfig>()
  const write = pending<void>()
  replies.set('api_get_model_config', read.promise)
  replies.set('api_save_model_config', write.promise)
  const { root, button, change, text, view } = settings()
  await settle()
  const automatic = root.findByProps({ role: 'switch' })
  expect(automatic.props['aria-label']).toBe('Summarize automatically')
  expect(text()).toContain('If you choose a cloud provider, it receives meeting content')
  const minutes = root.findByProps({ inputMode: 'numeric' })
  edit(minutes, '44')
  change('zh-CN')
  expect(automatic.props['aria-label']).toBe('自动生成摘要')
  expect(automatic.props['aria-checked']).toBe(false)
  expect(text()).toContain('如果选择云服务商，相关会议内容会发送给该服务商处理')
  expect(text()).toContain('摘要模板')
  expect(text()).toContain(literal)
  expect(toggle).not.toHaveBeenCalled()
  expect(emit).not.toHaveBeenCalled()
  expect(view.storage.setItem).not.toHaveBeenCalled()
  const config: ModelConfig = {
    provider: 'ollama', model: literal, whisperModel: 'medium-q5_0', apiKey: null, ollamaEndpoint: null,
    summaryMaxTokens: null, claudeCliPath: null,
  }
  await act(async () => read.resolve(config))
  expect(button('保存').props.disabled).toBe(false)
  await act(async () => { await button('保存').props.onClick() })
  change('en')
  expect(minutes.props.value).toBe('44')
  expect(invoke.mock.calls.map(([name]) => name).sort()).toEqual([
    'api_get_auto_generate_setting', 'api_get_model_config', 'api_get_summary_timeout', 'api_list_templates', 'api_save_model_config', 'get_ollama_models',
  ])
  expect(invoke.mock.calls.at(-1)).toEqual(['api_save_model_config', config])
  expect(emit).not.toHaveBeenCalled()
  expect(toast.success).not.toHaveBeenCalled()
  await act(async () => write.resolve())
  expect(emit).toHaveBeenCalledTimes(1)
  expect(emit.mock.calls[0][0]).toBe('model-config-updated')
  expect(emit.mock.calls[0][1]).toMatchObject(config)
  expect(toast.success.mock.calls).toEqual([['Model settings saved successfully']])
  expect(view.values.get('summaryLanguageDefault')).toBe('zh-tw')
  expect(view.values.get('summaryLanguageRecents')).toBe('["zh-tw","en"]')
  expect(listen.mock.calls.filter(([name]) => name === 'model-config-updated')).toHaveLength(1)
  act(() => automatic.props.onClick())
  expect(toggle.mock.calls).toEqual([[true]])
})

test('failed summary settings reads and saves report in the language current at completion', async () => {
  const read = pending<ModelConfig>()
  const write = pending<void>()
  replies.set('api_get_model_config', read.promise)
  replies.set('api_save_model_config', write.promise)
  const { button, change } = settings()
  change('zh-CN')
  await act(async () => read.reject(new Error(literal)))
  expect(toast.error.mock.calls).toEqual([['无法加载模型设置']])
  await act(async () => { await button('保存').props.onClick() })
  change('en')
  await act(async () => write.reject(new Error(literal)))
  expect(toast.error.mock.calls).toEqual([['无法加载模型设置'], ['Failed to save model settings']])
  expect(invoke.mock.calls.filter(([name]) => name === 'api_get_model_config')).toHaveLength(1)
  expect(invoke.mock.calls.filter(([name]) => name === 'api_save_model_config')).toHaveLength(1)
  expect(toggle).not.toHaveBeenCalled()
  expect(emit).not.toHaveBeenCalled()
  expect(toast.success).not.toHaveBeenCalled()
})
