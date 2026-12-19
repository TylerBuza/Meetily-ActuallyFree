import React from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, spyOn, test } from 'bun:test'
import { installWindow } from './window'
import { renderLocalized } from './render'

const device = 'System default {device} 原文 $&'
const options = [{ name: device, device_type: 'Input' }, { name: '第二个', device_type: 'Input' }] as const
const push = mock((_href: string) => {})
const error = mock((_title: string, _options: { description: string }) => {})
const select = mock((_value: string) => {})
const mute = mock(() => {})
const gainLive = mock((_value: number) => {})
const gainCommit = mock((_value: number) => {})
const state = { isRecording: true, isPaused: false, isStopping: false, activeDuration: 3650.5, recordingDuration: 4200 }
const listeners = new Map<string, (event: { payload: unknown }) => void>()
const listen = mock(async (name: string, handler: (event: { payload: unknown }) => void) => {
  listeners.set(name, handler)
  return () => listeners.delete(name)
})
const invoke = mock(async (name: string, _args?: unknown): Promise<void> => {
  if (name !== 'start_audio_level_monitoring' && name !== 'stop_audio_level_monitoring') throw new Error(`Unexpected command: ${name}`)
})
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
const content = ({ children }: React.PropsWithChildren<{ onEscapeKeyDown: (event: KeyboardEvent) => void }>) => <>{children}</>
mock.module('next/navigation', () => ({ usePathname: () => '/groups', useRouter: () => ({ push }) }))
mock.module('sonner', () => ({ toast: { error } }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/event', () => ({ listen }))
mock.module('@/contexts/RecordingStateContext', () => ({ useRecordingState: () => state }))
mock.module('@/components/ui/tooltip', () => ({ Tooltip: wrap, TooltipTrigger: wrap, TooltipContent: wrap, Hint: wrap }))
mock.module('@/components/ui/popover', () => ({ Popover: wrap, PopoverTrigger: wrap, PopoverAnchor: wrap, PopoverContent: content }))
const { RecordingVoiceLane } = await import('../../src/components/RecordingVoiceLane')
const { LiveAudioVisualizer } = await import('../../src/components/LiveAudioVisualizer')
const { RecordingPill } = await import('../../src/components/recording/RecordingPill')

beforeEach(() => {
  listeners.clear()
  for (const fn of [push, error, select, mute, gainLive, gainCommit, invoke, listen]) fn.mockClear()
  state.isPaused = state.isStopping = false
})

function renderLane(props: Partial<React.ComponentProps<typeof RecordingVoiceLane>> = {}) {
  const view = installWindow()
  Object.assign(window, { matchMedia: () => ({ matches: true }) })
  return renderLocalized(<RecordingVoiceLane kind="mic" open onOpenChange={() => {}} savedValue={`${device} (input)`}
    options={[...options]} onSelect={select} onMute={mute} gain={1.2} onGainLive={gainLive} onGainCommit={gainCommit}
    {...props} />, 'en', view)
}

test('picker and gain keep the preview monitor, raw names and keyboard actions across a switch', async () => {
  const { change, root, text } = renderLane()
  await act(async () => {})
  const open = root.findAllByType('button').find(button => button.props['aria-haspopup'] === 'dialog')!
  act(() => open.props.onClick())
  const menu = root.findAllByType(content)[1]
  const fields = root.findAllByProps({ role: 'radio' })
  const slider = root.findByProps({ role: 'slider' })
  expect(fields.map(field => field.props['aria-checked'])).toEqual([true, false])
  expect(menu.props['aria-label']).toBe('Microphone devices')
  expect(slider.props['aria-valuetext']).toBe('1.2×')
  act(() => listeners.get('audio-levels')!({ payload: { levels: [{ device_name: device, rms_level: 0.03 }] } }))
  const meter = root.findAllByProps({ role: 'group' }).at(-1)!
  const bars = () => meter.findAllByType('span').map(node => node.props.style?.transform).filter(Boolean)
  const levels = bars()
  expect(levels.length).toBeGreaterThan(0)
  change('zh-CN')
  expect(text()).toContain(device)
  expect(root.findAllByType(content)[1]).toBe(menu)
  expect(menu.props['aria-label']).toBe('麦克风设备')
  expect(slider.props['aria-label']).toBe('麦克风音量')
  expect(meter.props['aria-label']).toBe('麦克风音频电平')
  expect(bars()).toEqual(levels)
  expect(listen).toHaveBeenCalledTimes(1)
  expect(invoke.mock.calls).toEqual([['start_audio_level_monitoring', { deviceNames: [device] }]])
  expect(select).not.toHaveBeenCalled()
  expect(mute).not.toHaveBeenCalled()
  for (const flags of [{ isComposing: true }, { keyCode: 229 }]) {
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', ...flags })
    act(() => {
      slider.props.onKeyDown({ key: 'ArrowUp', ...flags })
      menu.props.onEscapeKeyDown(event)
      document.dispatchEvent(event)
    })
    expect(event.defaultPrevented).toBe(true)
    expect(root.findAllByType(content)[1]).toBe(menu)
  }
  expect(gainLive).not.toHaveBeenCalled()
  expect(gainCommit).not.toHaveBeenCalled()
  act(() => slider.props.onKeyDown({ key: 'ArrowUp', preventDefault: () => {} }))
  expect(gainLive.mock.calls).toEqual([[1.3]])
  expect(gainCommit.mock.calls).toEqual([[1.3]])
  act(() => fields[1].props.onClick())
  expect(select.mock.calls).toEqual([['第二个 (input)']])
  expect(root.findAllByType(content)).toHaveLength(1)
})

test('unavailable names and disabled live controls remain separate from the localized description', () => {
  const { root, text, change } = renderLane({
    kind: 'output', live: true, muted: true, disabled: true, savedValue: `${device} (output)`,
    options: [{ name: 'Other', device_type: 'Output' }], source: <span>原文</span>,
  })
  expect(text()).toContain(`${device} is not connected.`)
  change('zh-CN')
  expect(text()).toContain(`${device} 未连接。`)
  expect(root.findAllByType('button').find(node => node.props['aria-label'] === '输出设置')!.props.disabled).toBe(true)
  const muted = root.findByProps({ 'aria-label': '取消输出静音' })
  expect(muted.props.disabled).toBe(true)
  expect(muted.props['aria-pressed']).toBe(true)
  expect(select).not.toHaveBeenCalled()
  expect(invoke).not.toHaveBeenCalled()
})

test('macOS keeps the system output choice unavailable and displays the existing capture note', () => {
  const { text, change, root } = renderLane({ kind: 'output', savedValue: null, macDefaultOutput: true, live: true })
  expect(text()).toContain('System default')
  change('zh-CN')
  expect(text()).toContain('macOS 会录制当前系统输出。')
  expect(text()).toContain('系统默认')
  expect(root.findByProps({ role: 'slider' }).props.tabIndex).toBe(-1)
  expect(root.findAllByType('button').find(node => node.props['aria-label'] === '输出设置')!.props.disabled).toBe(true)
  expect(invoke).not.toHaveBeenCalled()
})

test('quiet and limiter warnings update in place without restarting sampling or adjusting gain', async () => {
  let now = 0
  const clock = spyOn(performance, 'now').mockImplementation(() => now)
  try {
    const { root, change } = renderLocalized(<LiveAudioVisualizer active source="system" />)
    await act(async () => {})
    const emit = listeners.get('recording-audio-levels')!
    const meter = root.findByProps({ role: 'group' })
    act(() => {
      for (now = 0; now <= 5000; now += 40) emit({ payload: { source: 'system', rms: 0.002, peak: 0.008 } })
    })
    const badge = root.findByProps({ role: 'status' })
    expect(meter.props['aria-label']).toBe('System audio level. Very quiet.')
    expect(badge.props.title).toContain('If someone is speaking')
    change('zh-CN')
    expect(badge.props['aria-label']).toContain('如果有人正在说话')
    expect(badge.props.title).toContain('请停止调高')
    expect(meter.props['aria-label']).toBe('系统音频电平。音量过低。')
    act(() => {
      for (now = 5100; now <= 5900; now += 40) emit({ payload: { source: 'system', rms: 0.5, peak: 0.9, limiter_hit: true } })
    })
    expect(meter.props.title).toContain('请调低系统增益或播放音量')
    expect(meter.props['aria-label']).toBe('系统音频电平。音量过大。')
    change('en')
    expect(root.findByProps({ role: 'status' }).children).toEqual(['Too loud'])
    expect(meter.props.title).toContain('Lower system gain or playback volume')
    expect(listen).toHaveBeenCalledTimes(1)
    expect(invoke).not.toHaveBeenCalled()
  } finally {
    clock.mockRestore()
  }
})

test('a pending pause keeps the same action and elapsed time, and a rejected pause uses the current language', async () => {
  let fail!: (error: string) => void
  invoke.mockImplementationOnce(() => new Promise<void>((_done, reject) => { fail = reject }))
  const { change, root, text } = renderLocalized(<RecordingPill />)
  const pause = root.findByProps({ 'aria-label': 'Pause recording' })
  expect(text()).toContain('1:00:50')
  act(() => { void pause.props.onClick() })
  change('zh-CN')
  expect(pause.props.disabled).toBe(true)
  expect(pause.props['aria-label']).toBe('暂停录制')
  expect(text()).toContain('1:00:50')
  await act(async () => fail(device))
  expect(error.mock.calls).toEqual([['无法暂停录制', { description: device }]])
  expect(invoke.mock.calls).toEqual([['pause_recording']])
  expect(push).not.toHaveBeenCalled()
  state.isPaused = true
  change('en')
  expect(pause.props['aria-label']).toBe('Resume recording')
  expect(pause.props.disabled).toBe(false)
  state.isStopping = true
  change('zh-CN')
  expect(text()).toContain('正在停止')
  expect(pause.props.disabled).toBe(true)
  expect(root.findByProps({ 'aria-label': '停止录制' }).props.disabled).toBe(true)
  act(() => root.findByProps({ 'aria-label': '返回实时录制' }).props.onClick())
  expect(push.mock.calls).toEqual([['/']])
})
