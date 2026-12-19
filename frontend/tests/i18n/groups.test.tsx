import React from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, test } from 'bun:test'
import { renderLocalized } from './render'
import { translate } from '../../src/i18n'
import { formatShortDate } from '../../src/lib/dates'
import { GROUP_COLORS } from '../../src/lib/group-colors'
import type { GroupKind, GroupSummary } from '../../src/lib/workspace-api'

const group: GroupSummary = {
  id: 'group:1', name: 'Design 团队 {name} $&', kind: 'project', color: 'blue',
  schedule: { weekdays: [1], time: '09:30', cadence: 'weekly', anchorDate: '2026-09-21' },
  description: 'Original note', meetingCount: 2, createdAt: '2026-09-21',
}
const date = new Date(2026, 8, 28, 12)
const meeting = {
  id: 'meeting:1', group_id: 'other', title: 'Meeting · 周会 {name}', created_at: date.toISOString(), duration_seconds: 3900,
}
const meetings = [meeting]
const detail = {
  ...group, frequent: [], rare: [],
  meetings: [{ meetingId: meeting.id, title: meeting.title, createdAt: meeting.created_at,
    durationSeconds: meeting.duration_seconds, present: ['You', 'Speaker 2', '王林'] }],
}
let loaded: () => void
let answer: (value: string) => void
const invoke = mock(async (command: string, args: unknown) => {
  switch (command) {
    case 'api_update_group': return { ...group, ...(args as object) }
    case 'api_get_group': loaded(); return detail
    case 'api_list_action_items': return []
    case 'api_get_summary': return null
    case 'api_get_meeting_notes': return { markdown: '别改 {text} $&' }
    case 'ask_live_assistant': return new Promise<string>(resolve => { answer = resolve })
    default: throw new Error(`Unexpected command ${command}`)
  }
})
const toast = { success: mock((_text: string) => {}), error: mock(() => {}) }
const move = mock(async (_ids: string[], _id: string, _name: string) => true)
const wrap = ({ children }: { children: React.ReactNode }) => <>{children}</>
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('next/navigation', () => ({ useRouter: () => ({}) }))
mock.module('next/link', () => ({ default: wrap }))
mock.module('sonner', () => ({ toast }))
mock.module('@/lib/meeting-actions', () => ({ moveMeetingsToGroup: move }))
mock.module('@/lib/recording-launch', () => ({ launchRecording: () => { throw new Error('unexpected recording') } }))
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({ meetings }) }))
mock.module('@/contexts/WorkspaceContext', () => ({
  useWorkspace: () => ({ groups: [group], groupById: (id: string) => id === group.id ? group : undefined }),
}))
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: any) => open ? children : null, DialogContent: wrap,
  DialogTitle: wrap, DialogDescription: wrap, DialogHeader: wrap, DialogFooter: wrap,
}))
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: wrap, DropdownMenuTrigger: wrap, DropdownMenuContent: () => null, DropdownMenuItem: wrap,
}))
mock.module('@/components/ui/time-picker', () => ({ TimePicker: (props: any) => <input type="time" {...props} /> }))
mock.module('@/components/ui/checkbox', () => ({ Checkbox: (props: any) => <input type="checkbox" {...props} /> }))
mock.module('@/components/ui/switch', () => ({ Switch: (props: any) => <input type="checkbox" {...props} /> }))
mock.module('@/components/ui/tooltip', () => ({ Hint: wrap }))
mock.module('@/components/actions/ActionItemsList', () => ({ ActionItemsList: () => null }))
const { GROUP_KINDS } = await import('../../src/lib/workspace-api')
const { GroupEditorHost, openGroupEditor } = await import('../../src/components/groups/GroupEditor')
const { GroupDetailView } = await import('../../src/components/groups/GroupDetailView')
const { AddMeetingsDialog } = await import('../../src/components/groups/AddMeetingsDialog')
const { groupOptions, GROUP_KIND_LABEL_KEYS, GROUP_KIND_HINT_KEYS, GROUP_COLOR_LABEL_KEYS, kindLabelKey } =
  await import('../../src/components/groups/GroupBits')

beforeEach(() => {
  for (const fn of [invoke, toast.success, toast.error, move]) fn.mockClear()
})

test('group types, hints, colors and counts use complete keys with the existing wire identifiers', () => {
  for (const { id, label, hint } of GROUP_KINDS) {
    expect(translate('en', GROUP_KIND_LABEL_KEYS[id])).toBe(label)
    expect(translate('en', GROUP_KIND_HINT_KEYS[id])).toBe(hint)
    expect(translate('zh-CN', GROUP_KIND_LABEL_KEYS[id])).toMatch(/\p{Script=Han}/u)
    expect(translate('zh-CN', GROUP_KIND_HINT_KEYS[id])).toMatch(/\p{Script=Han}/u)
    expect(kindLabelKey(id)).toBe(id === 'other' ? null : GROUP_KIND_LABEL_KEYS[id])
  }
  for (const { key, label } of GROUP_COLORS) {
    expect(translate('en', GROUP_COLOR_LABEL_KEYS[key])).toBe(label)
    expect(translate('zh-CN', GROUP_COLOR_LABEL_KEYS[key])).toMatch(/\p{Script=Han}/u)
  }
  for (const kind of ['unknown', 'constructor', '__proto__']) expect(kindLabelKey(kind as GroupKind)).toBeNull()
  const [option] = groupOptions([group], translate.bind(null, 'zh-CN'))
  expect(option).toEqual({ label: group.name, value: group.id, color: group.color, description: '2 个会议' })
})

test('an open group editor updates its schedule preview and preserves every edited field on save', async () => {
  const { root, change, button, text } = renderLocalized(<GroupEditorHost />)
  act(() => openGroupEditor({ groupId: group.id }))
  const name = '周会 {name} $&'
  const description = 'You · Speaker 2'
  act(() => {
    root.findByProps({ id: 'group-name' }).props.onChange({ target: { value: name } })
    root.findByProps({ id: 'group-note' }).props.onChange({ target: { value: description } })
    root.findByProps({ 'aria-label': 'Violet' }).props.onClick()
    root.findByProps({ 'aria-label': 'Group type' }).findAllByProps({ role: 'radio' })[1].props.onClick()
    root.findByProps({ type: 'time' }).props.onChange('21:37')
    button('Wed').props.onClick()
    button('Every other week').props.onClick()
  })
  expect(text()).toContain('Every other Mon, Wed at')
  change('zh-CN')
  expect(text()).toContain('每两周的周一、周三')
  expect(root.findByProps({ 'aria-label': '紫色' }).props['aria-checked']).toBe(true)
  expect(root.findByProps({ id: 'group-note' }).props.value).toBe(description)
  expect(root.findByProps({ id: 'group-name' }).props.value).toBe(name)
  expect(button('周三').props['aria-pressed']).toBe(true)
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => root.findByType('form').props.onSubmit({ preventDefault() {} }))
  expect(invoke.mock.calls).toEqual([['api_update_group', {
    groupId: group.id, name, description, kind: 'customer', color: 'violet',
    schedule: { weekdays: [1, 3], time: '21:37', cadence: 'biweekly', anchorDate: '2026-09-21' },
  }]])
  expect(toast.success.mock.calls).toEqual([['分组已更新']])
})

test('search, checked IDs and the move warning survive a change before moving meetings', async () => {
  const close = mock((_open: boolean) => {})
  const { root, text, change, button } = renderLocalized(<AddMeetingsDialog open group={group} onOpenChange={close} />)
  act(() => {
    root.findByProps({ placeholder: 'Find meetings' }).props.onChange({ target: { value: '周会' } })
    root.findByProps({ type: 'checkbox' }).props.onCheckedChange(true)
  })
  change('zh-CN')
  expect(root.findByProps({ placeholder: '查找会议' }).props.value).toBe('周会')
  expect(root.findByProps({ type: 'checkbox' }).props.checked).toBe(true)
  expect(text()).toContain('1 个会议将从其他分组移入')
  expect(text()).toContain('1小时05分')
  expect(text()).toContain(meeting.title)
  expect(text()).toContain(group.name)
  expect(move).not.toHaveBeenCalled()
  await act(async () => button('添加 1 个会议').props.onClick())
  expect(move.mock.calls).toEqual([[[meeting.id], group.id, group.name]])
  expect(close.mock.calls).toEqual([[false]])
})

test('a translated group suggestion sends the same prompt, context and aliases only once', async () => {
  const ready = new Promise<void>(resolve => { loaded = resolve })
  const { button, change, text } = renderLocalized(<GroupDetailView groupId={group.id} />)
  await act(async () => { await ready })
  change('zh-CN')
  expect(text()).toContain('You, Speaker 2, 王林')
  expect(text()).toContain('使用云端模型时，服务商会收到相关会议内容和你的问题')
  expect(text()).toContain(group.name)
  expect(text()).toContain('1小时05分')
  await act(async () => button('上次发生了什么？').props.onClick())
  const calls = invoke.mock.calls.filter(([name]) => name === 'ask_live_assistant')
  expect(calls).toHaveLength(1)
  const payload = calls[0][1] as Record<string, string>
  expect(payload.question).toBe('What happened last time?')
  expect(payload.transcriptContext).toBe(
    `### ${meeting.title} (${formatShortDate(date)})\nPeople: You, Speaker 2, 王林\nNo summary.\nNotes: 别改 {text} $&`,
  )
  expect(payload.persona).toContain(`group "${group.name}"`)
  expect(text()).toContain('正在阅读相关记录…')
  change('en')
  expect(text()).toContain('Reading the records…')
  expect(text()).toContain('its provider receives the meeting context and your question')
  await act(async () => answer('原文 {name} Speaker 2'))
  change('zh-CN')
  expect(text()).toContain('原文 {name} Speaker 2')
  expect(invoke.mock.calls.map(([name]) => name)).toEqual([
    'api_list_action_items', 'api_get_group', 'api_get_summary', 'api_get_meeting_notes', 'ask_live_assistant',
  ])
})
