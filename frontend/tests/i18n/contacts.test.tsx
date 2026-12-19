import React from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, test } from 'bun:test'
import { renderLocalized } from './render'
import { translate } from '../../src/i18n'
import type { ContactRow } from '../../src/lib/workspace-api'
import type { PersonProfile } from '../../src/types'
import type { ComboboxProps } from '../../src/components/ui/combobox'

const people: ContactRow[] = [
  { id: 'p1', displayName: 'You {name} $&', role: '主持人', company: 'Studio', meetingCount: 1, groups: [] },
  { id: 'p2', displayName: 'Speaker 2', role: 'Engineer', company: 'Studio', meetingCount: 5, groups: [] },
]
const personById = (id: string) => people.find(person => person.id === id)
const profile: PersonProfile = {
  ...people[0], groups: [], notes: '原始私密笔记', totalSpeakingSeconds: 3900, messageCount: 1,
  meetings: [{
    meetingId: 'm1', title: 'Meeting · Plan', messageCount: 1, speakingSeconds: 3900,
    createdAt: '2026-09-28T12:00:00', excerpt: 'Original transcript {name} $&',
  }],
}
const invoke = mock(async (command: string, args: Record<string, unknown>) => {
  switch (command) {
    case 'api_get_person_profile': return profile
    case 'api_list_action_items': return []
    case 'api_update_person': return { ...people[0], ...args }
    case 'api_update_person_notes': return
    case 'api_merge_people': return personById(args.targetId as string)
    case 'ask_person': return '原文 [01:23]'
    default: throw new Error(`Unexpected command: ${command}`)
  }
})
const router = { replace: mock((_path: string) => {}), push: mock((_path: string) => {}) }
const params = new URLSearchParams('id=p1')
const wrap = ({ children }: { children: React.ReactNode }) => <>{children}</>
const picker = (_props: ComboboxProps) => null
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('next/navigation', () => ({ useSearchParams: () => params, useRouter: () => router }))
mock.module('next/link', () => ({ default: wrap }))
mock.module('sonner', () => ({ toast: { success: () => {}, error: () => {} } }))
mock.module('@/contexts/WorkspaceContext', () => ({ useWorkspace: () => ({ people, personById, peopleLoaded: true }) }))
mock.module('@/hooks/useLabs', () => ({ useLabs: () => ({ labs: { voiceProfiles: false } }) }))
mock.module('@/hooks/useVoiceProfiles', () => ({ useVoiceProfiles: () => [{ person_id: 'p1', name: 'You', samples: 3, meetings: 2 }] }))
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: any) => open ? children : null, DialogContent: wrap,
  DialogTitle: wrap, DialogDescription: wrap, DialogHeader: wrap, DialogFooter: wrap,
}))
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: wrap, DropdownMenuTrigger: wrap, DropdownMenuContent: wrap, DropdownMenuSeparator: () => null,
  DropdownMenuItem: ({ onSelect, children }: any) => <button onClick={onSelect}>{children}</button>,
}))
mock.module('@/components/ui/combobox', () => ({ Combobox: picker }))
mock.module('@/components/ui/checkbox', () => ({ Checkbox: (props: any) => <input type="checkbox" {...props} /> }))
mock.module('@/components/ui/select', () => ({
  Select: (props: any) => <select value={props.value} onChange={props.onValueChange}>{props.children}</select>,
  SelectTrigger: wrap, SelectContent: wrap, SelectValue: () => null, SelectItem: 'option',
}))
mock.module('@/components/ui/tooltip', () => ({ Hint: wrap }))
mock.module('@/components/actions/ActionItemsList', () => ({ ActionItemsList: () => null }))
const { default: Contacts } = await import('../../src/app/contacts/page')
const { default: Person } = await import('../../src/app/person/page')
const { describeVoiceSource } = await import('../../src/lib/voice-profiles')

beforeEach(() => {
  invoke.mockClear()
  router.replace.mockClear()
})

async function renderPerson() {
  const page = renderLocalized(<Person />)
  await act(async () => {})
  expect(invoke.mock.calls.map(([name]) => name)).toEqual(['api_get_person_profile', 'api_list_action_items'])
  invoke.mockClear()
  return page
}

test('contact search, sort, selection and nondefault merge target survive live switching', async () => {
  const { root, button, text, change } = renderLocalized(<Contacts />)
  act(() => {
    root.findByProps({ 'aria-label': 'Search contacts' }).props.onChange({ target: { value: 'Studio' } })
    root.findByType('select').props.onChange('meetings')
  })
  act(() => {
    for (const box of root.findAllByProps({ type: 'checkbox' }).filter(node => node.type === 'input')) box.props.onCheckedChange()
  })
  change('zh-CN')
  expect(root.findByProps({ 'aria-label': '搜索联系人' }).props.value).toBe('Studio')
  expect(root.findByType('select').props.value).toBe('meetings')
  expect(text()).toContain('已选择 2 项')
  act(() => button('合并').props.onClick())
  expect(text()).toContain('其余联系人会被移除')
  const targets = () => root.findAllByProps({ role: 'radio' })
  expect(targets()[0].props['aria-checked']).toBe(true)
  act(() => targets()[1].props.onClick())
  change('en')
  expect(targets()[1].props['aria-checked']).toBe(true)
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => button(`Merge into ${people[0].displayName}`).props.onClick())
  expect(invoke.mock.calls).toEqual([['api_merge_people', { sourceId: 'p2', targetId: 'p1' }]])
})

test('contact edits opened from the profile keep the draft and the rename warning', async () => {
  const { root, button, text, change } = await renderPerson()
  act(() => button('Edit').props.onClick())
  const values = ['林 {name} $&', 'Speaker 2', 'Studio · 团队', 'test@example.invalid', '555-0100']
  act(() => root.findAllByType('input').forEach((node, i) => node.props.onChange({ target: { value: values[i] } })))
  change('zh-CN')
  expect(text()).toContain('重命名会更新所有将其标记为发言人的会议')
  expect(root.findAllByType('input').map(node => node.props.value)).toEqual(values)
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => button('保存').props.onClick())
  expect(invoke.mock.calls.filter(([name]) => name === 'api_update_person')).toEqual([['api_update_person', {
    personId: 'p1', displayName: values[0], role: values[1], company: values[2], email: values[3], phone: values[4],
  }]])
})

test('profile merge selection and deletion warnings do not trigger an action on switch', async () => {
  const { root, button, text, change } = await renderPerson()
  act(() => button('Merge into…').props.onClick())
  act(() => root.findByType(picker).props.onChange('p2'))
  change('zh-CN')
  expect(root.findByType(picker).props.value).toBe('p2')
  expect(button('合并到Speaker 2').props.disabled).toBe(false)
  act(() => button('取消').props.onClick())
  act(() => button('删除联系人…').props.onClick())
  expect(text()).toContain('他们的行动项将失去负责人。会议会保留。')
  change('en')
  expect(text()).toContain('Their lines in meetings go back to generic speaker labels')
  expect(invoke).not.toHaveBeenCalled()
  expect(router.replace).not.toHaveBeenCalled()
})

test('private note autosave keeps one pending write and preserves profile disclosures and excerpts', async () => {
  const { root, change, text } = await renderPerson()
  let flush!: () => void
  const schedule = mock((fn: () => void) => { flush = fn; return 1 })
  Object.assign(window, { setTimeout: schedule, clearTimeout: () => {} })
  const draft = '私密笔记 {name} Speaker 2 $&'
  act(() => root.findByProps({ rows: 5 }).props.onChange({ target: { value: draft } }))
  change('zh-CN')
  expect(root.findByProps({ rows: 5 }).props.value).toBe(draft)
  expect(text()).toContain('保存中…')
  expect(text()).toContain('不会将这些笔记加入发送给 AI 的提示词')
  expect(text()).toContain('云端提供商会收到他们的发言和会议摘要')
  expect(text()).toContain('声纹档案已关闭')
  expect(text()).toContain('Original transcript {name} $&')
  expect(text()).toContain('1 小时 5 分钟')
  expect(schedule).toHaveBeenCalledTimes(1)
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => flush())
  expect(text()).toContain('已保存')
  change('en')
  expect(text()).toContain('Saved')
  expect(invoke.mock.calls).toEqual([['api_update_person_notes', { personId: profile.id, notes: draft }]])
})

test('the profile overview shortcut keeps its canonical prompt; typed Chinese is sent literally', async () => {
  const { root, button, change } = await renderPerson()
  change('zh-CN')
  const label = '帮我梳理一下我们的历史'
  await act(async () => button(label).props.onClick())
  expect(invoke.mock.calls[0]).toEqual(['ask_person', {
    personId: 'p1',
    question: 'Create a concise profile overview of this person based only on their meeting records. Cover recurring topics, decisions, commitments, collaboration patterns, and recent changes. Cite the meeting title and date for every substantive point, and keep recorded facts apart from inference.',
  }])
  const field = () => root.findByProps({ rows: 1 }).props
  act(() => field().onChange({ target: { value: label, style: {} } }))
  await act(async () => field().onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {} }))
  expect(invoke.mock.calls[1]).toEqual(['ask_person', { personId: profile.id, question: label }])
  expect(invoke).toHaveBeenCalledTimes(2)
})

test('all voice source count variants use the supplied numbers without inferring identity', () => {
  for (const samples of [1, 3]) {
    for (const meetings of [1, 2]) {
      const source = { samples, meetings }
      expect(describeVoiceSource(source, translate.bind(null, 'en'))).toBe(
        `${samples} clear turn${samples === 1 ? '' : 's'} in ${meetings} meeting${meetings === 1 ? '' : 's'}`,
      )
      expect(describeVoiceSource(source, translate.bind(null, 'zh-CN'))).toBe(`${meetings} 场会议中的 ${samples} 段清晰语音`)
    }
  }
})
