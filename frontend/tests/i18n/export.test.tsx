import React from 'react'
import { act, type ReactTestInstance } from 'react-test-renderer'
import { beforeEach, expect, mock, test } from 'bun:test'
import { renderLocalized } from './render'
import { installWindow } from './window'

const meetings = [
  { id: 'a', title: 'Meeting · A', duration_seconds: 3900, created_at: '2026-09-28T10:00:00' },
  { id: 'b', title: '林 {section} $&', duration_seconds: 300, created_at: '2026-09-29T10:00:00' },
]
const row = { id: 'r1', speaker: 'You + 林 + Speaker 2', audio_start_time: 3783.5, text: 'Preserve {text} $& 原文' }
const summary = { plan: { title: '计划', blocks: [{ id: '1', type: 'text', content: 'Call Friday', color: '' }] } }
const linkKey = 'meetily_export_link_style'
const close = mock((_open: boolean) => {})
const success = mock((_message: string) => {})
const error = mock((_message: string, _options: { description?: string }) => {})
const save = mock(async (_format: string, _text: string, _name: string) => true)
const copy = mock(async (_text: string) => {})
let secondSummary: Promise<unknown> | undefined
type ReadRequest = { meetingId: string; limit?: number; offset?: number; forExport?: boolean }
const invoke = mock(async (command: string, { meetingId }: ReadRequest): Promise<unknown> => {
  switch (command) {
    case 'api_get_meeting_transcripts': return { total_count: 1, transcripts: [row], has_more: false }
    case 'api_get_meeting_notes': return { markdown: `笔记 ${meetingId}` }
    case 'api_list_action_items': return [{ text: 'Follow up', ownerLabel: 'You', dueText: 'Friday', done: false, meetingId }]
    case 'api_get_summary':
      if (meetingId === 'b' && secondSummary) return secondSummary
      return { meeting_id: meetingId, status: 'completed', data: summary }
    default: throw new Error(`Unexpected read: ${command}`)
  }
})
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
const dialog = ({ children }: React.PropsWithChildren<{ onOpenChange: (open: boolean) => void }>) => <>{children}</>
mock.module('@/components/ui/dialog', () => ({
  Dialog: dialog, DialogContent: wrap, DialogTitle: wrap, DialogDescription: wrap, DialogHeader: wrap, DialogFooter: wrap,
}))
mock.module('@/components/ui/checkbox', () => ({ Checkbox: (props: any) => <input type="checkbox" {...props} /> }))
mock.module('@/components/ui/select', () => ({
  Select: (props: any) => <select value={props.value} onChange={props.onValueChange}>{props.children}</select>,
  SelectTrigger: wrap, SelectContent: wrap, SelectValue: () => null, SelectItem: 'option',
}))
mock.module('sonner', () => ({ toast: { success, error } }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@/lib/exportSummary', () => ({ exportSummaryAs: save }))
mock.module('@/hooks/useUserName', () => ({ useUserName: () => 'Owner' }))
mock.module('@/lib/analytics', () => ({ default: { trackFeatureUsed: async () => {}, trackCopy: async () => {} } }))
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: copy } } })

const { ExportMeetingsDialog } = await import('../../src/components/meetings/ExportMeetingsDialog')
const { MeetingExportDialog } = await import('../../src/components/MeetingDetails/MeetingExportDialog')
const { useCopyOperations } = await import('../../src/hooks/meeting-details/useCopyOperations')
const { EXPORT_PARTS } = await import('../../src/lib/meeting-export')

function Single({ hasSummary = true }: { hasSummary?: boolean }) {
  const { handleExportMeeting } = useCopyOperations({ meeting: meetings[1], aiSummary: hasSummary ? summary : null })
  return <MeetingExportDialog open hasTranscript hasSummary={hasSummary} onOpenChange={close} onExport={handleExportMeeting} />
}

function option(root: ReactTestInstance, label: string) {
  return root.findAllByType('button').find(button => button.findAllByType('span').some(span => span.children.includes(label)))!
}

beforeEach(() => {
  secondSummary = undefined
  for (const fn of [invoke, close, error, success, save, copy]) fn.mockClear()
})

test('single export retains its step, content and saved link style and only closes after the write succeeds', async () => {
  const view = installWindow()
  view.values.set(linkKey, 'obsidian')
  const { button, text, root, change } = renderLocalized(<Single />, 'en', view)
  expect(option(root, 'Transcript + Summary').props['aria-pressed']).toBe(true)
  act(() => option(root, 'Transcript').props.onClick())
  change('zh-CN')
  expect(option(root, '转写内容').props['aria-pressed']).toBe(true)
  act(() => button('选择格式').props.onClick())
  expect(text()).toContain('请选择转写内容的格式。')
  expect(root.findByType('select').props.value).toBe('obsidian')
  for (const label of ['PDF', 'Word', '文本', 'Markdown', 'JSON', '剪贴板']) expect(option(root, label)).toBeDefined()
  change('en')
  expect(text()).toContain('Wikilinks to identified speakers')
  expect(view.storage.setItem).not.toHaveBeenCalled()
  let complete!: (saved: boolean) => void
  save.mockImplementationOnce(() => new Promise<boolean>(resolve => { complete = resolve }))
  await act(async () => option(root, 'Markdown').props.onClick())
  change('zh-CN')
  expect(button('返回').props.disabled).toBe(true)
  expect(option(root, '剪贴板').props.disabled).toBe(true)
  act(() => root.findByType(dialog).props.onOpenChange(false))
  expect(close).not.toHaveBeenCalled()
  expect(success).not.toHaveBeenCalled()
  expect(save).toHaveBeenCalledTimes(1)
  expect(invoke.mock.calls).toEqual([['api_get_meeting_transcripts', { meetingId: 'b', offset: 0, limit: 1 }]])
  const [format, output, name] = save.mock.calls[0]
  expect([format, name]).toEqual(['markdown', `${meetings[1].title} transcript`])
  expect(output).toContain(`title: "${meetings[1].title}"\nmeeting_id: "b"\ndate: 2026-09-29\nattendees:\n  - "[[林]]"`)
  expect(output).toContain(`## Transcript\n\n[1:03:03] **Owner (You) + [[林]] + Speaker 2:** ${row.text}`)
  expect(output).not.toContain('Call Friday')
  await act(async () => complete(true))
  expect(success.mock.calls).toEqual([['已导出为 Markdown']])
  expect(close.mock.calls).toEqual([[false]])
})

test('link style writes remain canonical and clipboard copy ignores interface language and wikilinks', async () => {
  const { root, button, change, view, text } = renderLocalized(<Single />, 'zh-CN')
  act(() => button('选择格式').props.onClick())
  expect(text()).toContain('请选择转写内容和摘要的格式。')
  expect(root.findByType('select').props.value).toBe('generic')
  act(() => root.findByType('select').props.onChange('obsidian'))
  change('en')
  act(() => button('Back').props.onClick())
  change('zh-CN')
  act(() => button('选择格式').props.onClick())
  expect(root.findByType('select').props.value).toBe('obsidian')
  expect(view.storage.setItem.mock.calls).toEqual([[linkKey, 'obsidian']])
  await act(async () => option(root, '剪贴板').props.onClick())
  expect(copy).toHaveBeenCalledTimes(1)
  expect(copy.mock.calls[0][0]).toContain('## Summary\n\n')
  expect(copy.mock.calls[0][0]).toContain('Call Friday')
  expect(copy.mock.calls[0][0]).toContain(`## Transcript\n\n[1:03:03] **Owner (You) + 林 + Speaker 2:** ${row.text}`)
  expect(success.mock.calls).toEqual([['转写内容和摘要已复制']])
  expect(save).not.toHaveBeenCalled()
})

test('unavailable sections stay disabled and cancelled saves retain the format step with unavailable storage', async () => {
  const view = installWindow()
  view.storage.getItem.mockImplementation(key => {
    if (key === linkKey) throw new Error('blocked')
    return view.values.get(key) ?? null
  })
  view.storage.setItem.mockImplementation(() => { throw new Error('blocked') })
  const { root, button, change, text } = renderLocalized(<Single hasSummary={false} />, 'en', view)
  change('zh-CN')
  expect(option(root, '摘要').props.disabled).toBe(true)
  expect(option(root, '转写内容 + 摘要').props.disabled).toBe(true)
  expect(option(root, '转写内容').props['aria-pressed']).toBe(true)
  act(() => button('选择格式').props.onClick())
  expect(root.findByType('select').props.value).toBe('generic')
  act(() => root.findByType('select').props.onChange('obsidian'))
  save.mockResolvedValueOnce(false)
  await act(async () => option(root, '文本').props.onClick())
  change('en')
  expect(text()).toContain('Choose a format for the transcript.')
  expect(root.findByType('select').props.value).toBe('obsidian')
  expect(option(root, 'Text').props.disabled).toBe(false)
  expect(save.mock.calls[0][0]).toBe('txt')
  expect(close).not.toHaveBeenCalled()
  expect(success).not.toHaveBeenCalled()
})

test('a summary-only save failure keeps the diagnostic, selection and filename, with no transcript lookup', async () => {
  const { root, button, text, change } = renderLocalized(<Single />)
  act(() => option(root, 'Summary').props.onClick())
  act(() => button('Choose format').props.onClick())
  change('zh-CN')
  expect(text()).toContain('请选择摘要的格式。')
  const detail = 'Native error: {format} $& 文件'
  save.mockRejectedValueOnce(new Error(detail))
  await act(async () => option(root, 'JSON').props.onClick())
  expect(error.mock.calls).toEqual([['导出失败', { description: detail }]])
  expect(invoke).not.toHaveBeenCalled()
  expect(save.mock.calls[0][2]).toBe(`${meetings[1].title} summary`)
  expect(save.mock.calls[0][1]).toContain('Call Friday')
  expect(close).not.toHaveBeenCalled()
  expect(success).not.toHaveBeenCalled()
  change('en')
  expect(text()).toContain('Choose a format for the summary.')
  expect(option(root, 'JSON').props.disabled).toBe(false)
})

test('batch format, selected sections and active progress survive switching without mixing document languages', async () => {
  const { root, change, button, text } = renderLocalized(<ExportMeetingsDialog open meetings={meetings} onOpenChange={close} />)
  const parts = () => root.findAllByType('input')
  expect(root.findAllByType('label').map(node => node.children.at(-1))).toEqual(EXPORT_PARTS.map(part => part.label))
  act(() => {
    parts()[0].props.onCheckedChange(false)
    parts()[3].props.onCheckedChange(true)
    option(root, 'Markdown').props.onClick()
  })
  change('zh-CN')
  expect(root.findByProps({ role: 'radiogroup' }).props['aria-label']).toBe('格式')
  expect(option(root, 'Markdown').props['aria-checked']).toBe(true)
  expect(parts().map(node => node.props.checked)).toEqual([false, true, true, true])
  expect(root.findAllByType('label').map(node => node.children.at(-1))).toEqual(['你的笔记', '行动项', 'AI 摘要', '转写内容'])
  expect(invoke).not.toHaveBeenCalled()
  let finish!: (value: unknown) => void
  secondSummary = new Promise(resolve => { finish = resolve })
  await act(async () => button('导出').props.onClick())
  expect(text()).toContain('正在准备 1 / 2…')
  change('en')
  expect(button('Preparing 1 of 2…').props.disabled).toBe(true)
  expect(button('Cancel').props.disabled).toBe(true)
  act(() => root.findByType(dialog).props.onOpenChange(false))
  expect(close).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  await act(async () => finish({ meeting_id: 'b', data: summary, status: 'completed' }))
  expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual(
    meetings.flatMap(() => ['api_list_action_items', 'api_get_summary', 'api_get_meeting_transcripts']),
  )
  expect(save).toHaveBeenCalledTimes(1)
  const [format, output, name] = save.mock.calls[0]
  expect(format).toBe('markdown')
  expect(name).toMatch(/^Meetings \(2\) \d{4}-\d{2}-\d{2}$/)
  expect(output).toContain('1h 05m')
  const documents = output.split('\n\n---\n\n')
  expect(documents).toHaveLength(2)
  for (const [index, part] of documents.entries()) {
    expect(part).toStartWith(`# ${meetings[index].title}`)
    expect(part).not.toContain('## Your notes')
    expect(part).toContain('## Action items\n\n- [ ] Follow up (You, Friday)')
    expect(part).toContain('## AI summary\n\n')
    expect(part).toContain(`## Transcript\n\n[1:03:03] **${row.speaker}:** ${row.text}`)
  }
  expect(success.mock.calls).toEqual([['2 meetings exported']])
  expect(close.mock.calls).toEqual([[false]])
})

test('a failed selected section names the literal meeting, stops all output and permits an explicit retry', async () => {
  const { root, change, button } = renderLocalized(<ExportMeetingsDialog open meetings={meetings} onOpenChange={close} />)
  let fail!: (reason: unknown) => void
  secondSummary = new Promise((_, reject) => { fail = reject })
  await act(async () => button('Export').props.onClick())
  change('zh-CN')
  await act(async () => fail(new Error('private fixture detail')))
  expect(error.mock.calls).toEqual([['导出失败', {
    description: `无法读取会议“${meetings[1].title}”的“AI 摘要”。未保存任何文件，请重试。`,
  }]])
  expect(close).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
  expect(success).not.toHaveBeenCalled()
  expect(invoke.mock.calls.at(-1)).toEqual(['api_get_summary', { meetingId: 'b', forExport: true }])
  secondSummary = undefined
  act(() => option(root, '文本').props.onClick())
  await act(async () => button('导出').props.onClick())
  expect(save).toHaveBeenCalledTimes(1)
  expect(save.mock.calls[0][0]).toBe('txt')
  expect(close.mock.calls).toEqual([[false]])
  expect(success.mock.calls).toEqual([['已导出 2 个会议']])
})
