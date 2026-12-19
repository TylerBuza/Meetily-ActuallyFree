import React from 'react'
import { act } from 'react-test-renderer'
import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test'
import { renderLocalized } from './render'
import type { GroupSummary } from '../../src/lib/workspace-api'
import type { UpdateInfo } from '../../src/services/updateService'

const now = new Date(2026, 8, 28, 9, 0)
const meeting = { id: 'meeting:1', title: 'Meeting · 周会 $& {title}', created_at: now.toISOString() }
const group: GroupSummary = {
  id: 'group:1', name: '林 {name} $&', meetingCount: 2, createdAt: now.toISOString(),
  schedule: { cadence: 'weekly', weekdays: [now.getDay()], time: '09:30' },
}
const items = [
  { personId: 'p1', personName: 'You', ownerLabel: 'You' },
  { ownerLabel: 'You' },
  { ownerLabel: 'YOU' },
  { ownerLabel: 'Team' },
].map((owner, index) => ({
  ...owner, id: `a${index}`, text: `Speaker ${index}: 原文 {text}`, meetingId: meeting.id,
  meetingTitle: meeting.title, transcriptId: `line:${index}`, audioTime: 62.95,
}))
let groups: GroupSummary[]
let platform: string
const invoke = mock(async (name: string, _params: unknown) => {
  if (name === 'api_list_action_items') return items
  if (name === 'open_external_url') return
  throw new Error(`Unexpected ${name}`)
})
const launch = mock((_navigate: unknown, _options: unknown) => {})
const version = mock(async () => 'test-1')
const check = mock(async (_force: boolean): Promise<UpdateInfo> => ({ available: false, currentVersion: 'test-1' }))
const success = mock((_message: string) => {})
const updateDialog = (_props: { open: boolean; updateInfo: UpdateInfo | null }) => null
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@tauri-apps/api/app', () => ({ getVersion: version }))
mock.module('next/link', () => ({ default: 'a' }))
mock.module('next/image', () => ({ default: 'img' }))
mock.module('sonner', () => ({ toast: { success } }))
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({ meetings: [meeting] }) }))
mock.module('@/contexts/WorkspaceContext', () => ({ useWorkspace: () => ({ groups }) }))
mock.module('@/hooks/usePermissionCheck', () => ({ usePermissionCheck: () => ({ isChecking: true }) }))
mock.module('@/components/PermissionWarning', () => ({ PermissionWarning: () => null }))
mock.module('@/lib/recording-launch', () => ({ launchRecording: launch }))
mock.module('@/services/updateService', () => ({ updateService: { checkForUpdates: check } }))
mock.module('@/components/UpdateDialog', () => ({ UpdateDialog: updateDialog }))
mock.module('@/hooks/usePlatform', () => ({ usePlatform: () => platform }))
const { HomeDashboard } = await import('../../src/components/home/HomeDashboard')
const { About } = await import('../../src/components/About')

beforeEach(() => {
  groups = []
  platform = 'windows'
  setSystemTime(now)
  for (const fn of [invoke, launch, version, check, success]) fn.mockClear()
})
afterEach(() => setSystemTime())

test('recent dates and counts change while meeting links, excerpts and literal owner names stay intact', async () => {
  const { text, change, root } = renderLocalized(<HomeDashboard />)
  await act(async () => {})
  const actionItemsHeading = () => root.findAllByType('h2').at(-1)!
  expect(actionItemsHeading().children).toContain('Open action items')
  expect(actionItemsHeading().findByType('span').children).toEqual(['4'])
  const links = () => root.findAllByType('a')
  const before = links().map(node => node.props.href)
  change('zh-CN')
  expect(actionItemsHeading().children).toContain('待办行动项')
  expect(actionItemsHeading().findByType('span').children).toEqual(['4'])
  expect(text()).toContain('9月28日星期一')
  expect(text()).toContain('今天 ')
  expect(text()).toContain(meeting.title)
  expect(links().slice(1).map(node => node.findAllByType('span')[1].children[0])).toEqual(['You', '你', 'YOU'])
  expect(links()[1].props.href).toBe('/meeting-details?id=meeting%3A1&t=line%3A0&ts=62')
  expect(links()[1].props.title).toContain(meeting.title)
  expect(text()).toContain(items[0].text)
  change('en')
  expect(links().map(node => node.props.href)).toEqual(before)
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(launch).not.toHaveBeenCalled()
})

test('upcoming group actions keep their exact target and require an explicit click', async () => {
  groups = [group]
  const { root, text, change } = renderLocalized(<HomeDashboard />)
  await act(async () => {})
  change('zh-CN')
  expect(text()).toContain('30 分钟后')
  expect(launch).not.toHaveBeenCalled()
  act(() => root.findByProps({ title: `录制“${group.name}”会议` }).props.onClick())
  expect(launch.mock.calls.map(([, options]) => options)).toEqual([{ group: { id: group.id, name: group.name } }])
  expect(invoke).toHaveBeenCalledTimes(1)
})

test('About discloses cloud use and switches language during a single user-initiated update check', async () => {
  let finish!: (info: UpdateInfo) => void
  check.mockImplementationOnce(() => new Promise<UpdateInfo>(resolve => { finish = resolve }))
  const { button, text, change, root } = renderLocalized(<About />)
  await act(async () => {})
  expect(text()).toContain('If you choose a cloud provider')
  expect(text()).toContain('Assistant clients you approve')
  expect(check).not.toHaveBeenCalled()
  act(() => { void button('Check for Updates').props.onClick() })
  change('zh-CN')
  expect(button('检查中...').props.disabled).toBe(true)
  expect(text()).toContain('如果选择云服务商，处理请求所需的内容会发送给该服务商')
  expect(text()).toContain('即使使用本地模型，你授权的助手客户端也可以将获准访问的会议内容发送给其他服务')
  expect(root.findByType('img').props.alt).toBe('Meetily 标志')
  await act(async () => finish({ available: false, currentVersion: 'test-1' }))
  expect(success.mock.calls).toEqual([['你已是最新版本']])
  expect(check.mock.calls).toEqual([[true]])
  expect(root.findByType(updateDialog).props.open).toBe(false)
  expect(version).toHaveBeenCalledTimes(1)
  expect(invoke).not.toHaveBeenCalled()
})

test('macOS keeps its releases link and never starts the updater when the locale changes', async () => {
  platform = 'macos'
  const { button, change } = renderLocalized(<About />, 'zh-CN')
  await act(async () => {})
  expect(button('查看 macOS 版本')).toBeDefined()
  change('en')
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => button('View macOS Releases').props.onClick())
  expect(invoke.mock.calls).toEqual([['open_external_url', { url: 'https://github.com/TylerBuza/Meetily-ActuallyFree/releases' }]])
  expect(check).not.toHaveBeenCalled()
})
