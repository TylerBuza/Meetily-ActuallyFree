import React from 'react'
import { act, type ReactTestInstance } from 'react-test-renderer'
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import type { ComboboxProps } from '../../src/components/ui/combobox'
import type { CurrentMeeting } from '../../src/components/Sidebar/SidebarProvider'
import type { GroupSummary } from '../../src/lib/workspace-api'
import { renderLocalized } from './render'
import { installWindow } from './window'

const now = new Date(2026, 8, 28, 19, 30)
const group: GroupSummary = { id: 'g:1', name: '小组 {count} $&', meetingCount: 2, createdAt: now.toISOString() }
const person = { id: 'p+1', displayName: 'You', company: '林', role: 'Speaker 2', meetingCount: 1 }
const workspace = { groups: [group], people: [person], groupById: (id: string) => id === group.id ? group : undefined }
const meetings: CurrentMeeting[] = [
  { id: 'a:1', title: 'Meeting · 讨论 {title} $&', duration_seconds: 3900, created_at: now.toISOString(), group_id: group.id },
  { id: 'b', title: 'Untitled meeting', duration_seconds: 80, created_at: new Date(2026, 8, 27, 17).toISOString(), group_id: group.id },
  { id: 'c', title: '旧会议', duration_seconds: 22, created_at: new Date(2025, 8, 28, 14).toISOString() },
  { id: 'd', title: '' },
]
const setCurrentMeeting = mock((_value: CurrentMeeting) => {})
const sidebar = { meetings, meetingsStatus: 'ready', currentMeeting: meetings[0], setCurrentMeeting }
const push = mock((_url: string) => {})
const replaceState = mock((_state: unknown, _title: string, _url: string) => {})
const openImportDialog = mock(() => {})
const success = mock((_message: string) => {})
const error = mock((_message: string, _options?: { description: string }) => {})
const invoke = mock(async (command: string, _args: Record<string, unknown>): Promise<unknown> => {
  switch (command) {
    case 'api_get_person_profile': return { meetings: [{ meetingId: meetings[0].id }] }
    case 'api_save_meeting_title':
    case 'api_delete_meeting':
    case 'api_set_meetings_group': return
    default: throw new Error(`Unexpected command: ${command}`)
  }
})
const picker = (props: ComboboxProps) => props.trigger ?? null
const exportDialog = (_props: { open: boolean; meetings: CurrentMeeting[] }) => null
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@/lib/analytics', () => ({ default: { trackMeetingDeleted: () => {} } }))
mock.module('next/navigation', () => ({ useRouter: () => ({ push }) }))
mock.module('sonner', () => ({ toast: { error, success } }))
mock.module('@/contexts/ImportDialogContext', () => ({ useImportDialog: () => ({ openImportDialog }) }))
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => sidebar }))
mock.module('@/contexts/WorkspaceContext', () => ({ useWorkspace: () => workspace }))
mock.module('@/components/meetings/ExportMeetingsDialog', () => ({ ExportMeetingsDialog: exportDialog }))
mock.module('@/components/groups/GroupEditor', () => ({ openGroupEditor: () => {} }))
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: any) => open ? children : null, DialogContent: wrap, DialogDescription: wrap,
  DialogFooter: wrap, DialogHeader: wrap, DialogTitle: wrap,
}))
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: wrap, DropdownMenuContent: wrap, DropdownMenuTrigger: wrap, DropdownMenuSeparator: () => null,
  DropdownMenuItem: ({ children, onSelect }: any) => <button onClick={onSelect}>{children}</button>,
  DropdownMenuSub: wrap, DropdownMenuSubContent: wrap, DropdownMenuSubTrigger: wrap,
}))
mock.module('@/components/ui/checkbox', () => ({ Checkbox: (props: any) => <input type="checkbox" {...props} /> }))
mock.module('@/components/ui/combobox', () => ({ Combobox: picker }))
mock.module('@/components/ui/select', () => ({
  Select: (props: any) => <select value={props.value} onChange={props.onValueChange}>{props.children}</select>,
  SelectTrigger: 'span', SelectContent: wrap, SelectItem: 'option', SelectValue: () => null,
}))
const { default: Library } = await import('../../src/app/meetings/page')
const { deleteMeetings, moveMeetingsToGroup, renameMeeting } = await import('../../src/lib/meeting-actions')
const { writeLiveNotes, readLiveNotes } = await import('../../src/lib/live-session')
const { onWorkspaceChange } = await import('../../src/lib/workspace-api')

beforeEach(() => {
  setSystemTime(now)
  sidebar.meetings = meetings
  for (const fn of [setCurrentMeeting, invoke, success, error, openImportDialog, push, replaceState]) fn.mockClear()
})
afterEach(() => setSystemTime())

function openRowMenu(row: ReactTestInstance) {
  const trigger = row.findAllByType('button').find(node => node.props['aria-haspopup'] === 'menu')!
  act(() => trigger.props.onClick({ stopPropagation() {}, detail: 1 }))
}

function library(search = '') {
  const view = installWindow()
  Object.assign(window, { location: { pathname: '/meetings', search }, history: { state: null, replaceState } })
  const page = renderLocalized(<Library />, 'en', view)
  return {
    ...page,
    rows: () => page.root.findAllByType('li'),
    filters: () => page.root.findAllByType('select').map(node => node.props),
    edit: () => page.root.findAllByType('input').find(node => node.props.autoFocus)!,
    confirm: () => page.root.findAllByType('button').find(node => node.props.autoFocus)!,
  }
}

test('library headings, counts and badges change without overwriting literal or automatic titles', () => {
  const { root, rows, change, text } = library()
  const headings = () => root.findAllByType('section').map(section => section.findByType('h2').children[0])
  expect(text()).toContain('4 meetings · 1 hour recorded · 1 group')
  expect(headings().slice(0, 2)).toEqual(['Today', 'Yesterday'])
  change('zh-CN')
  expect(text()).toContain('4 个会议 · 已录制 1 小时 · 1 个分组')
  expect(headings()).toEqual(['今天', '昨天', '2025年9月', '未标注日期'])
  expect(text()).toContain('9月28日 19:30')
  expect(text()).toContain('1小时05分')
  const labels = () => rows().map(row => row.findByType('input').props['aria-label'])
  expect(labels()).toEqual([`选择 ${meetings[0].title}`, '选择 Untitled meeting', '选择 旧会议', '选择 未命名会议'])
  expect(rows()[0].findByProps({ 'aria-label': `${meetings[0].title} 的操作` })).toBeDefined()
  expect(rows()[3].findAllByType('button').some(node => node.props.title === '未命名会议')).toBe(true)
  act(() => rows()[3].props.onClick({}))
  expect(setCurrentMeeting.mock.calls).toEqual([[{ id: 'd', title: '' }]])
  change('en')
  expect(labels().slice(-1)).toEqual(['Select Untitled meeting'])
  expect(push.mock.calls).toEqual([['/meeting-details?id=d']])
  expect(invoke).not.toHaveBeenCalled()
})

test('an inline rename stays mounted through a switch across midnight and IME selection cannot commit it', async () => {
  const { button, change, edit, rows } = library()
  const draft = ' 重命名 · You {title} $& '
  openRowMenu(rows()[0])
  act(() => button('Rename').props.onClick())
  const input = edit()
  setSystemTime(new Date(2026, 8, 29, 0, 1))
  change('zh-CN')
  expect(edit()).toBe(input)
  expect(input.props['aria-label']).toBe('会议标题')
  expect(input.props.defaultValue).toBe(meetings[0].title)
  act(() => {
    input.props.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } })
    input.props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false }, keyCode: 229 })
  })
  change('en')
  expect(edit().props['aria-label']).toBe('Meeting title')
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => input.props.onKeyDown({
    key: 'Enter', nativeEvent: { isComposing: false }, currentTarget: { value: draft },
    preventDefault() {}, stopPropagation() {},
  }))
  expect(invoke.mock.calls).toEqual([['api_save_meeting_title', { meetingId: meetings[0].id, title: draft.trim() }]])
  const update = setCurrentMeeting.mock.calls[0][0] as unknown as (previous: CurrentMeeting) => CurrentMeeting
  expect(update(meetings[0])).toEqual({ ...meetings[0], title: draft.trim() })
})

test('the linked person query and filter state survive translation without reloading the profile', async () => {
  const { filters, rows, root, change, text, button } = library('?person=p%2B1')
  change('zh-CN')
  await act(async () => {})
  const contact = () => root.findByType(picker).props
  expect(contact().value).toBe(person.id)
  expect(contact().options[0].description).toBe('Speaker 2 · 林 · 1 个会议')
  expect(contact().options[0].label).toBe('You')
  act(() => {
    root.findByProps({ 'aria-label': '筛选会议' }).props.onChange({ target: { value: '小组' } })
    filters()[0].onChange(group.id)
    filters()[1].onChange('week')
    filters()[2].onChange('longest')
  })
  expect(text()).toContain('已显示 1 / 共 4')
  change('en')
  expect(rows()).toHaveLength(1)
  expect(filters().map(filter => filter.value)).toEqual([group.id, 'week', 'longest'])
  expect(root.findByProps({ 'aria-label': 'Filter meetings' }).props.value).toBe('小组')
  expect(contact().options[0].description).toBe('Speaker 2 · 林 · 1 meeting')
  expect(invoke.mock.calls).toEqual([['api_get_person_profile', { personId: person.id }]])
  expect(replaceState).not.toHaveBeenCalled()
  openRowMenu(rows()[0])
  act(() => button('Rename').props.onClick())
  const input = root.findByProps({ 'aria-label': 'Meeting title' })
  change('zh-CN')
  expect(root.findByProps({ 'aria-label': '会议标题' })).toBe(input)
  act(() => input.props.onKeyDown({ key: 'Escape', nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} }))
  expect(invoke).toHaveBeenCalledTimes(1)
  act(() => button('清除筛选').props.onClick())
  expect(replaceState.mock.calls).toEqual([[null, '', '/meetings']])
  expect(rows()).toHaveLength(meetings.length)
  expect(filters().map(filter => filter.value)).toEqual(['__all__', 'any', 'longest'])
})

test('range selection, group targets and export payload keep original IDs, names and titles', async () => {
  const { rows, root, change, text, button } = library()
  act(() => rows()[0].props.onClick({ ctrlKey: true }))
  change('zh-CN')
  act(() => rows()[2].props.onClick({ shiftKey: true }))
  expect(text()).toContain('已选 3 项')
  expect(rows()[0].findByType('input').props['aria-label']).toBe(`取消选择 ${meetings[0].title}`)
  for (const props of [{ isComposing: true }, { keyCode: 229 }]) {
    act(() => { window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape', ...props })) })
  }
  expect(text()).toContain('已选 3 项')
  act(() => button('导出').props.onClick())
  change('en')
  expect(root.findByType(exportDialog).props.meetings).toEqual(meetings.slice(0, 3).map(meeting => ({
    ...meeting, groupName: meeting.group_id ? group.name : null,
  })))
  act(() => root.findByType(exportDialog).props.onOpenChange(false))
  const move = () => root.findAllByType(picker)[1].props
  expect(move().createLabel(group.name)).toBe(`Create group “${group.name}”`)
  expect(invoke).not.toHaveBeenCalled()
  let finish!: (value: unknown) => void
  invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  act(() => { void move().onChange(group.id, move().options[0]) })
  change('zh-CN')
  expect(move().createLabel(group.name)).toBe(`新建分组“${group.name}”`)
  await act(async () => finish(3))
  expect(invoke.mock.calls).toEqual([['api_set_meetings_group', { meetingIds: ['a:1', 'b', 'c'], groupId: group.id }]])
  expect(success.mock.calls).toEqual([[`3 个会议已移至 ${group.name}`]])
  expect(text()).not.toContain('已选 3 项')
  expect(push).not.toHaveBeenCalled()
})

test('delete keeps the warning and busy lock, only retiring notes for acknowledged IDs', async () => {
  const { rows, change, button, text, confirm } = library()
  const announcements: unknown[] = []
  const stop = onWorkspaceChange(['notes', 'meetings'], event => announcements.push(event))
  writeLiveNotes({ markdown: 'preserve', json: [], failedMeetingId: 'b' })
  act(() => rows()[0].props.onClick({ ctrlKey: true }))
  act(() => rows()[1].props.onClick({ shiftKey: true }))
  act(() => button('Delete').props.onClick())
  expect(text()).toContain('Audio files stay in your recordings folder.')
  change('zh-CN')
  expect(text()).toContain('删除 2 个会议？')
  expect(text()).toContain('音频文件仍保留在你的录音文件夹中')
  expect(invoke).not.toHaveBeenCalled()
  let reject!: (reason: unknown) => void
  invoke.mockResolvedValueOnce(undefined).mockImplementationOnce(() => new Promise((_, fail) => { reject = fail }))
  const log = spyOn(console, 'error').mockImplementation(() => {})
  try {
    await act(async () => { void confirm().props.onClick() })
    expect(announcements).toEqual([{ kind: 'notes', deletedMeetingId: 'a:1' }])
    change('en')
    expect(confirm().props.disabled).toBe(true)
    expect(button('Cancel').props.disabled).toBe(true)
    await act(async () => reject(new Error('synthetic lock')))
    expect(readLiveNotes()?.markdown).toBe('preserve')
    expect(announcements).toEqual([{ kind: 'notes', deletedMeetingId: 'a:1' }, { kind: 'meetings', meetingIds: ['a:1'] }])
    expect(invoke.mock.calls).toEqual([['api_delete_meeting', { meetingId: 'a:1' }], ['api_delete_meeting', { meetingId: 'b' }]])
    expect(success.mock.calls).toEqual([['Meeting deleted']])
    expect(error.mock.calls).toEqual([['Could not delete 1 meeting']])
    expect(text()).not.toContain('2 selected')
    change('zh-CN')
    expect(await deleteMeetings(['b', 'c'])).toEqual(['b', 'c'])
    expect(readLiveNotes()).toBeNull()
    expect(success.mock.calls.at(-1)).toEqual(['已删除 2 个会议'])
  } finally {
    stop()
    log.mockRestore()
    writeLiveNotes(null)
  }
})

test('rename failures preserve native details, group notices distinguish removal and a missing name', async () => {
  const { change } = library()
  change('zh-CN')
  expect(await renameMeeting('a:1', '  ')).toBe(false)
  expect(invoke).not.toHaveBeenCalled()
  const detail = 'Native: {title} $& 详情'
  invoke.mockRejectedValueOnce(new Error(detail))
  expect(await renameMeeting('a:1', '草稿')).toBe(false)
  expect(error.mock.calls).toEqual([['会议标题不能为空'], ['无法重命名会议', { description: detail }]])
  await moveMeetingsToGroup(['b'], 'g:1')
  await moveMeetingsToGroup(['b', 'c'], null)
  change('en')
  await moveMeetingsToGroup(['b'], null)
  await moveMeetingsToGroup(['b', 'c'], 'g:1')
  expect(success.mock.calls).toEqual([
    ['会议已移至分组'], ['2 个会议已从分组中移除'], ['Meeting removed from its group'], ['2 meetings moved to the group'],
  ])
})

test('an empty library changes language without opening import or starting a recording', () => {
  sidebar.meetings = []
  const { text, change, button } = library()
  expect(text()).toContain('No meetings yet')
  change('zh-CN')
  expect(text()).toContain('还没有会议')
  expect(push).not.toHaveBeenCalled()
  expect(openImportDialog).not.toHaveBeenCalled()
  act(() => button('导入录音').props.onClick())
  expect(openImportDialog).toHaveBeenCalledTimes(1)
  act(() => button('开始录制').props.onClick())
  expect(push.mock.calls).toEqual([['/']])
})
