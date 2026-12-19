import React from 'react'
import { act } from 'react-test-renderer'
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test'
import type { MeetingMetadata, StoredTranscript } from '../../src/services/indexedDBService'
import { renderLocalized } from './render'

const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: React.PropsWithChildren<{ open: boolean }>) => open ? <>{children}</> : null,
  DialogContent: wrap, DialogTitle: wrap, DialogDescription: wrap, DialogHeader: wrap, DialogFooter: wrap,
}))
mock.module('@/components/ui/scroll-area', () => ({ ScrollArea: wrap }))
const error = mock((_title: string, _opts: { description: string }) => {})
mock.module('sonner', () => ({ toast: { error } }))
const { TranscriptRecovery } = await import('../../src/components/TranscriptRecovery')

const now = new Date(2026, 8, 28, 12).getTime()
const first: MeetingMetadata = {
  meetingId: 'meeting-123', title: 'You · 会议 {date} $&', startTime: now - 600_000,
  lastUpdated: now - 180_000, transcriptCount: 1, savedToSQLite: false,
}
const second = { ...first, meetingId: 'meeting-456', title: 'Preview', transcriptCount: 11, folderPath: 'fixture' }
const segments: StoredTranscript[] = Array.from({ length: 11 }, (_, index) => ({
  meetingId: second.meetingId, text: `原文 {shown} $& #${index}`, confidence: 0.85, sequenceId: index, storedAt: now,
  timestamp: index === 0 ? new Date(second.startTime).toISOString() : index === 1 ? 'invalid' : '',
  audio_start_time: 62.9, speaker: 'You', source: 'mic',
}))
function pending<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
const close = mock(() => {})
const load = mock(async (_id: string): Promise<StoredTranscript[]> => [])
const recover = mock(async (_id: string) => {})
const remove = mock(async (_id: string) => {})
let restore: () => void
beforeEach(() => {
  setSystemTime(now)
  const log = spyOn(console, 'error').mockImplementation(() => {})
  restore = () => log.mockRestore()
  for (const fn of [close, load, recover, remove, error]) fn.mockReset()
  load.mockResolvedValue([])
})
afterEach(() => {
  restore()
  setSystemTime()
})

function renderRecovery(meetings: MeetingMetadata[] = [first, second]) {
  return renderLocalized(<TranscriptRecovery isOpen recoverableMeetings={meetings} onLoadPreview={load}
    onClose={close} onRecover={recover} onDelete={remove} />)
}

test('selection, pending preview, timestamps and the ten-segment limit survive live switches', async () => {
  const preview = pending<StoredTranscript[]>()
  load.mockResolvedValueOnce([{ ...segments[0], meetingId: first.meetingId }]).mockReturnValueOnce(preview.promise)
  const { root, text, change, view } = renderRecovery()
  await act(async () => {})
  expect(text()).toContain('We found 2 meetings that were interrupted.')
  expect(text()).toContain('3 minutes ago')
  expect(text()).toContain(`Started ${new Date(first.startTime).toLocaleString()}`)
  expect(text()).toContain('Showing the first transcript segment (of 1 total)')
  expect(text()).toContain('"1 transcript"')
  expect(text()).not.toContain('"1 transcripts"')
  const select = root.findAllByType('button')[1]
  act(() => { void select.props.onClick() })
  expect(text()).toContain('Loading preview...')
  change('zh-CN')
  expect(root.findByType('h4').children).toEqual([second.title])
  expect(text()).toContain('正在加载预览…')
  expect(text()).toContain(first.title)
  expect(text()).toContain('3 分钟前')
  expect(text()).toContain(`开始于 ${new Date(second.startTime).toLocaleString('zh-CN')}`)
  expect(root.findAllByType('span').filter(span => span.props.title).map(span => span.props.title)).toEqual(['无音频', '有可用音频'])
  const original = structuredClone(segments)
  await act(async () => preview.resolve(segments))
  expect(text()).toContain('显示前 10 条转写片段（共 11 条）')
  expect(text()).toContain('…以及另外 1 条转写内容')
  const stamps = [new Date(second.startTime).toLocaleTimeString(), '01:02', '--:--']
  for (const value of [...stamps, segments[0].text, segments[9].text]) expect(text()).toContain(value)
  expect(text()).not.toContain(segments[10].text)
  change('en')
  expect(text()).toContain('... and 1 more transcript')
  for (const value of [...stamps, segments[9].text]) expect(text()).toContain(value)
  expect(segments).toEqual(original)
  expect(load.mock.calls).toEqual([[first.meetingId], [second.meetingId]])
  expect(remove).not.toHaveBeenCalled()
  expect(recover).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
  expect(view.storage.setItem).not.toHaveBeenCalled()
})

test('a pending recovery remains locked and a failure uses the current language', async () => {
  const task = pending<void>()
  recover.mockReturnValueOnce(task.promise)
  const { text, change, button } = renderRecovery([first])
  await act(async () => {})
  expect(text()).toContain('We found 1 meeting that was interrupted.')
  expect(text()).toContain('No transcripts to preview')
  act(() => { void button('Recover').props.onClick() })
  change('zh-CN')
  expect(text()).toContain('没有可预览的转写内容')
  for (const label of ['恢复', '取消', '删除']) expect(button(label).props.disabled).toBe(true)
  expect(button('恢复').props['aria-busy']).toBe(true)
  await act(async () => task.reject(new Error('fixture only')))
  expect(error.mock.calls).toEqual([['无法恢复该会议', { description: '请重试。' }]])
  expect(button('恢复').props.disabled).toBe(false)
  expect(load.mock.calls).toEqual([[first.meetingId]])
  expect(recover.mock.calls).toEqual([[first.meetingId]])
  expect(close).not.toHaveBeenCalled()
  expect(remove).not.toHaveBeenCalled()
})

test('a destructive confirmation remains open, retains its warning and targets the same selected ID', async () => {
  const deletion = pending<void>()
  remove.mockReturnValueOnce(deletion.promise)
  const { root, button, text, change } = renderRecovery()
  await act(async () => {})
  await act(async () => { await root.findAllByType('button')[1].props.onClick() })
  act(() => button('Delete').props.onClick())
  expect(text()).toContain('This cannot be undone.')
  change('zh-CN')
  expect(text()).toContain('删除此未保存的录制？')
  expect(text()).toContain('已恢复的转写内容将被永久删除，此操作无法撤销。')
  expect(remove).not.toHaveBeenCalled()
  const confirm = root.findAllByType('button').find(node => node.props.autoFocus)!
  expect(confirm.children).toContain('删除')
  act(() => { void confirm.props.onClick() })
  change('en')
  expect(confirm.props.disabled).toBe(true)
  expect(confirm.props['aria-busy']).toBe(true)
  expect(button('Recover').props.disabled).toBe(true)
  await act(async () => deletion.reject(new Error('fixture only')))
  expect(error.mock.calls).toEqual([['Could not delete the recording', { description: 'Please try again.' }]])
  expect(remove.mock.calls).toEqual([[second.meetingId]])
  expect(root.findByType('h4').children).toEqual([second.title])
  expect(recover).not.toHaveBeenCalled()
  expect(close).not.toHaveBeenCalled()
})
