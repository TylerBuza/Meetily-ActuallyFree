import React from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, test } from 'bun:test'
import { installWindow } from './window'
import { renderLocalized } from './render'

const snapshot = { active_duration: 3783.9, recording_duration: 4222, is_paused: false,
  is_microphone_muted: false, is_system_audio_muted: false }
const invoke = mock(async (command: string, _options?: unknown): Promise<unknown> =>
  command === 'get_recording_state' ? snapshot : true)
const events = new Map<string, (event: { payload: { muted: boolean } }) => void>()
const listen = mock(async (name: string, handler: (event: { payload: { muted: boolean } }) => void) => {
  events.set(name, handler)
  return () => events.delete(name)
})
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen }))
mock.module('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({}) }))
mock.module('@/lib/app-theme', () => ({ useAppTheme: () => {} }))
mock.module('@/components/LiveAudioVisualizer', () => ({
  LiveAudioVisualizer: ({ active }: { active: boolean }) => <span data-active={active} />,
}))
const { default: MiniBarPage } = await import('../../src/app/minibar/page')
beforeEach(() => {
  events.clear()
  invoke.mockClear()
  listen.mockClear()
})

function compactWindow(view = installWindow()) {
  Object.assign(view.html, { classList: { add() {}, remove() {} } })
  const timer = mock((_tick: () => Promise<void>, _ms: number) => 42)
  Object.assign(window, { setInterval: timer, clearInterval: () => {} })
  const rendered = renderLocalized(<MiniBarPage />, 'zh-CN', view)
  return {
    ...rendered,
    timer,
    poll: timer.mock.calls[0][0],
    controls: () => rendered.root.findAllByType('button').filter(button =>
      button.props['aria-checked'] === undefined && button.props['aria-controls'] === undefined &&
      button.props['aria-busy'] === undefined),
    gear: () => rendered.root.findByProps({ 'aria-controls': 'compact-bar-settings' }),
    pin: () => rendered.root.findAllByType('button').find(button => button.props['aria-busy'] !== undefined)!,
    slider: () => rendered.root.findByProps({ type: 'range' }),
    frame: () => rendered.root.find(node => node.type === 'div' && node.props.className?.startsWith('af-minibar-frame ')),
  }
}

test('compact window follows language events without resetting its timer or overriding a newer mute', async () => {
  const { root, controls, change, text, timer, poll, view } = compactWindow()
  await act(async () => {})
  expect(view.html.lang).toBe('zh-CN')
  expect(text()).toContain('1:03:03')
  expect(text()).toContain('录制中')
  expect(controls().map(button => button.props['aria-label'])).toEqual([
    '停止录制', '暂停录制', '返回完整窗口', '麦克风静音', '输出静音',
  ])
  let release!: () => void
  invoke.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(snapshot) }))
  const mic = controls()[3]
  void poll()
  act(() => events.get('microphone-mute-changed')!({ payload: { muted: true } }))
  change('en')
  await act(async () => release())
  expect(controls()[3]).toBe(mic)
  expect(mic.props['aria-pressed']).toBe(true)
  expect(mic.props['aria-label']).toBe('Unmute microphone')
  expect(root.findAllByType('span').filter(s => 'data-active' in s.props).map(s => s.props['data-active'])).toEqual([false, true])
  expect(text()).toContain('1:03:03')
  expect(timer).toHaveBeenCalledTimes(1)
  expect(timer.mock.calls[0][1]).toBe(500)
  expect(listen).toHaveBeenCalledTimes(2)
  expect(invoke.mock.calls).toEqual([['get_recording_state'], ['get_recording_state']])
  invoke.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(true) }))
  act(() => mic.props.onClick())
  change('zh-CN')
  expect(mic.props['aria-label']).toBe('取消麦克风静音')
  expect(controls().every(button => button.props.disabled)).toBe(true)
  expect(invoke.mock.calls[2]).toEqual(['set_microphone_muted', { muted: false }])
  await act(async () => release())
  expect(controls().some(button => button.props.disabled)).toBe(false)
  expect(invoke).toHaveBeenCalledTimes(3)
  expect(view.storage.setItem).not.toHaveBeenCalled()
})

test('a paused compact bar keeps the current timer and one pending native stop', async () => {
  invoke.mockResolvedValueOnce({ ...snapshot, is_paused: true, is_system_audio_muted: true })
  const { change, text, controls, timer } = compactWindow()
  await act(async () => {})
  expect(text()).toContain('已暂停')
  expect(controls()[1].props['aria-label']).toBe('继续录制')
  expect(controls()[4].props['aria-label']).toBe('取消输出静音')
  change('en')
  expect(controls()[1].props['aria-label']).toBe('Resume recording')
  expect(controls()[4].props['aria-label']).toBe('Unmute output')
  let finish!: () => void
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(true) }))
  act(() => controls()[0].props.onClick())
  expect(text()).toContain('Finishing…')
  change('zh-CN')
  expect(text()).toContain('正在完成…')
  expect(text()).toContain('1:03:03')
  expect(controls().every(button => button.props.disabled)).toBe(true)
  await act(async () => finish())
  expect(invoke.mock.calls).toEqual([['get_recording_state'], ['stop_recording_from_minibar']])
  expect(listen).toHaveBeenCalledTimes(2)
  expect(timer).toHaveBeenCalledTimes(1)
})

test('compact appearance is localized; invalid and failed writes leave the last confirmed bar opacity', async () => {
  const store = installWindow()
  store.values.set('meetily_compact_bar_opacity', '0')
  const view = compactWindow(store)
  await act(async () => {})
  expect(view.slider().props).toMatchObject({ min: 70, max: 100, step: 5, value: 100 })
  expect(view.frame().props.style['--af-minibar-opacity']).toBe(1)
  expect(view.gear().props['aria-label']).toBe('浮动录制栏设置')
  await act(async () => view.gear().props.onClick())
  expect(view.pin().props['aria-checked']).toBe(true)
  expect(view.text()).toContain('始终置顶')
  expect(view.text()).toContain('录制栏不透明度')

  const slide = (value: number) => act(() => view.slider().props.onChange({ currentTarget: { valueAsNumber: value } }))
  slide(65)
  expect(store.storage.setItem).not.toHaveBeenCalled()
  slide(70)
  expect(view.slider().props['aria-valuetext']).toBe('70%')
  expect(store.values.get('meetily_compact_bar_opacity')).toBe('70')
  expect(view.frame().props.style['--af-minibar-opacity']).toBe(.7)
  store.storage.setItem.mockImplementationOnce(() => { throw new Error('storage unavailable') })
  slide(95)
  expect(view.slider().props.value).toBe(70)
  expect(view.frame().props.style['--af-minibar-opacity']).toBe(.7)
  expect(view.text()).toContain('无法保存不透明度')
  view.change('en')
  expect(view.text()).toContain('Bar opacity')
  expect(view.text()).toContain('Could not save opacity.')
})

test('a reopened bar applies the remembered opacity with its settings closed', () => {
  const store = installWindow()
  store.values.set('meetily_compact_bar_opacity', '70')
  const reopened = compactWindow(store)
  expect(reopened.slider().props.value).toBe(70)
  expect(reopened.frame().props.style['--af-minibar-opacity']).toBe(.7)
  expect(reopened.gear().props['aria-expanded']).toBe(false)
})

test('pin changes wait for native confirmation, reject duplicate clicks and reconcile a failed save', async () => {
  const view = compactWindow()
  await act(async () => {})
  view.change('en')
  await act(async () => view.gear().props.onClick())
  expect(view.pin().props['aria-checked']).toBe(true)
  let settle!: (pinned: boolean) => void
  invoke.mockImplementationOnce(() => new Promise(resolve => { settle = resolve }))
  act(() => view.pin().props.onClick())
  act(() => view.pin().props.onClick())
  expect(view.pin().props['aria-checked']).toBe(true)
  expect(view.pin().props['aria-disabled']).toBe(true)
  expect(invoke.mock.calls.filter(([, arg]) => (arg as { pinned?: boolean } | undefined)?.pinned === false)).toHaveLength(1)
  // An optional setting does not lock the recording commands.
  expect(view.controls().slice(0, 3).every(button => !button.props.disabled)).toBe(true)
  await act(async () => settle(false))
  expect(view.pin().props['aria-checked']).toBe(false)

  invoke.mockRejectedValueOnce(new Error('cannot replace preference')).mockResolvedValueOnce(false)
  await act(async () => view.pin().props.onClick())
  expect(view.pin().props['aria-checked']).toBe(false)
  expect(view.text()).toContain('Could not change pin.')
  expect(invoke.mock.calls.slice(-2)).toEqual([['compact_bar_pin', { pinned: true }], ['compact_bar_pin']])
})
