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

function compactWindow() {
  const view = installWindow()
  Object.assign(view.html, { classList: { add() {}, remove() {} } })
  const timer = mock((_tick: () => Promise<void>, _ms: number) => 42)
  Object.assign(window, { setInterval: timer, clearInterval: () => {} })
  const rendered = renderLocalized(<MiniBarPage />, 'zh-CN', view)
  return {
    ...rendered,
    timer,
    poll: timer.mock.calls[0][0],
    controls: () => rendered.root.findAllByType('button'),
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
