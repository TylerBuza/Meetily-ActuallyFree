import React from 'react'
import { act } from 'react-test-renderer'
import { beforeEach, expect, mock, test } from 'bun:test'
import { renderLocalized } from './render'
import type { ActionItem } from '../../src/lib/workspace-api'
import type { ComboboxProps } from '../../src/components/ui/combobox'

const item: ActionItem = {
  id: 'action:1', meetingId: 'meeting:1', meetingTitle: 'Meeting · 周会', meetingCreatedAt: '2026-09-28',
  text: 'Speaker 2: Confirm {name} $&', personId: 'contact:1', personName: 'You', ownerLabel: 'You',
  dueText: 'Friday', done: false, edited: false, source: 'ai', position: 1, audioTime: 123.45,
  transcriptId: 'line:1', createdAt: '2026-09-28', updatedAt: '2026-09-28',
}
const invoke = mock(async (_command: string, args: Record<string, unknown>) => ({ ...item, ...args }))
const error = mock((_label: string, _options: { description: string }) => {})
const picker = ({ trigger }: ComboboxProps) => trigger ?? null
const wrap = ({ children }: { children: React.ReactNode }) => <>{children}</>
mock.module('next/navigation', () => ({ useRouter: () => ({}) }))
mock.module('sonner', () => ({ toast: { error } }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@/components/ui/combobox', () => ({ Combobox: picker }))
mock.module('@/components/ui/tooltip', () => ({ Hint: wrap }))
mock.module('@/components/ui/popover', () => ({ Popover: wrap, PopoverContent: wrap, PopoverTrigger: wrap }))
mock.module('@/components/ui/checkbox', () => ({ Checkbox: () => null }))
mock.module('@/components/meeting/AudioPlayerBar', () => ({ formatPlayback: () => '2:03' }))
mock.module('@/hooks/useUserName', () => ({ useUserName: () => '小林 {name}' }))
mock.module('@/contexts/WorkspaceContext', () => ({
  useWorkspace: () => ({ people: [{ id: item.personId, displayName: item.personName }] }),
}))
const { ActionItemsList } = await import('../../src/components/actions/ActionItemsList')
const { ChatThread } = await import('../../src/components/chat/ChatThread')

beforeEach(() => {
  invoke.mockClear()
  error.mockClear()
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 0 })
})
const enter = (composing = false) => ({
  key: 'Enter', preventDefault() {}, nativeEvent: { isComposing: composing }, keyCode: composing ? 229 : 13,
})

test('action shortcuts save canonical values while names, quotes, timestamps and due text stay literal', async () => {
  const seek = mock((_seconds: number) => {})
  const { root, text, change, button } = renderLocalized(
    <ActionItemsList items={[item]} meetingId={item.meetingId} onItemsChange={() => {}} onSeek={seek} />,
  )
  const field = () => root.findByType('input').props
  const draft = '明天 {date} $&'
  act(() => field().onChange({ target: { value: draft } }))
  change('zh-CN')
  expect(text()).toContain(item.text)
  expect(button('Friday')).toBeDefined()
  expect(root.findAllByType('span').some(node => node.children.includes('You'))).toBe(true)
  expect(field().value).toBe(draft)
  act(() => field().onKeyDown(enter(true)))
  expect(invoke).not.toHaveBeenCalled()
  await act(async () => field().onKeyDown(enter()))
  expect(invoke.mock.calls[0]).toEqual(['api_update_action_item', {
    id: item.id, text: item.text, ownerLabel: 'You', personId: item.personId, dueText: draft, done: false,
  }])
  const choices = ['今天', '明天', '周五', '下周', '本月底']
  for (const label of choices) await act(async () => button(label).props.onClick())
  expect(invoke.mock.calls.slice(1).map(([, args]) => args.dueText)).toEqual(['Today', 'Tomorrow', 'Friday', 'Next week', 'End of month'])
  const owner = root.findByType(picker).props
  expect(owner.options.map(({ label }: { label: string }) => label)).toEqual(['小林 {name}（你）', 'You'])
  await act(async () => owner.onChange('you', owner.options[0]))
  expect(invoke.mock.calls.at(-1)?.[1]).toMatchObject({ personId: null, ownerLabel: 'You' })
  await act(async () => owner.onChange(`person:${item.personId}`, owner.options[1]))
  expect(invoke.mock.calls.at(-1)?.[1]).toMatchObject({ personId: item.personId, ownerLabel: 'You' })
  act(() => button('2:03').props.onClick())
  expect(seek.mock.calls).toEqual([[123.45]])
})

test('a language change keeps a pending action edit; save failure restores the original and reports the raw reason', async () => {
  let reject!: (reason: Error) => void
  invoke.mockImplementationOnce(async () => new Promise<never>((_, fail) => { reject = fail }))
  const changed = mock((_items: ActionItem[]) => {})
  const { root, change } = renderLocalized(
    <ActionItemsList items={[item]} meetingId={item.meetingId} onItemsChange={changed} />,
  )
  act(() => root.findByType('p').props.onClick())
  const field = () => root.findByType('textarea').props
  const draft = '笔记 {name} $&'
  act(() => field().onChange({ target: { value: draft, style: {} } }))
  change('zh-CN')
  expect(field().value).toBe(draft)
  act(() => field().onKeyDown(enter(true)))
  expect(invoke).not.toHaveBeenCalled()
  act(() => field().onKeyDown(enter()))
  change('en')
  await act(async () => reject(new Error('DB: {error} $&')))
  expect(invoke).toHaveBeenCalledTimes(1)
  expect(changed.mock.calls).toEqual([[[{ ...item, text: draft }]], [[item]]])
  expect(error.mock.calls).toEqual([['Could not update the action item', { description: 'DB: {error} $&' }]])
})

test('chat retains a typed question, previous answer and citation seek time', async () => {
  const question = '上次发生了什么？ {name} $&'
  const response = 'Speaker 2 [01:02:03] {answer} $&'
  const ask = mock(async (_question: string, _history: unknown[]) => response)
  const seek = mock((_seconds: number) => {})
  const save = mock((_key: string, _value: string) => {})
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: { getItem: () => null, setItem: save } })
  const { root, change, text } = renderLocalized(<ChatThread historyKey="meeting:test" ask={ask} onSeek={seek} />)
  const field = () => root.findByType('textarea').props
  act(() => field().onChange({ target: { value: question, style: {} } }))
  change('zh-CN')
  expect(field().value).toBe(question)
  expect(field().placeholder).toBe('输入问题…')
  act(() => field().onKeyDown(enter(true)))
  expect(ask).not.toHaveBeenCalled()
  await act(async () => field().onKeyDown(enter()))
  expect(ask.mock.calls).toEqual([[question, []]])
  const count = save.mock.calls.length
  change('en')
  expect(save.mock.calls).toHaveLength(count)
  expect(text()).toContain(question)
  const citation = root.findAllByType('button').find(node => node.children.includes('01:02:03'))!
  act(() => citation.props.onClick())
  expect(seek.mock.calls).toEqual([[3723]])
  act(() => field().onChange({ target: { value: 'Next?', style: {} } }))
  await act(async () => field().onKeyDown(enter()))
  expect(ask.mock.calls[1]).toEqual(['Next?', [{ question, answer: response }]])
  expect(save.mock.calls.at(-1)?.[0]).toBe('af-chat:meeting:test')
})

test('unknown failures re-render in the current language and retry resends the original question', async () => {
  const ask = mock(async (_question: string, _history: unknown[]) => 'ok')
  ask.mockRejectedValueOnce(null)
  const { text, button, change } = renderLocalized(
    <ChatThread historyKey="meeting:retry" suggestions={['Keep this prompt']} ask={ask} />,
  )
  await act(async () => button('Keep this prompt').props.onClick())
  expect(text()).toContain('Couldn’t answer: Request failed')
  change('zh-CN')
  expect(text()).toContain('无法回答：请求失败')
  change('en')
  await act(async () => button('Try again').props.onClick())
  expect(ask.mock.calls).toEqual([['Keep this prompt', []], ['Keep this prompt', []]])
})
