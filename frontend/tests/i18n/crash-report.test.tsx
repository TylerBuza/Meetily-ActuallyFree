import React from 'react'
import { act, create, type ReactTestRenderer } from 'react-test-renderer'
import { expect, mock, test } from 'bun:test'
import { I18nProvider, LOCALE_STORAGE_KEY } from '../../src/i18n'
import { installWindow } from './window'

const save = mock(() => {})
const dismiss = mock(async () => {})
const open = mock(() => {})
const choosePath = mock(() => {})
const resolved = mock(() => {})
mock.module('@/services/crashReportService', () => ({
  chooseCrashReportDestination: choosePath, createCrashReportZip: save,
  dismissCrashReport: dismiss, openCrashReportIssue: open,
}))
const Wrap = ({ children }: { children: React.ReactNode }) => <div>{children}</div>
mock.module('@/components/ui/dialog', () => ({
  Dialog: Wrap, DialogContent: Wrap, DialogDescription: Wrap, DialogHeader: Wrap, DialogTitle: Wrap,
}))
const { default: CrashReportDialog } = await import('../../src/components/CrashReportDialog')

test('a pending crash report is readable before setup and no language choice sends or saves it', async () => {
  const { values } = installWindow()
  values.set(LOCALE_STORAGE_KEY, 'zh-CN')
  let root!: ReactTestRenderer
  await act(async () => {
    root = create(<I18nProvider>
      <CrashReportDialog
        report={{ reportId: 'fixture', detectedAt: '', crashType: 'panic', appVersion: 'test-version' }}
        onResolved={resolved}
      />
    </I18nProvider>)
  })
  try {
    const chinese = JSON.stringify(root.toJSON())
    for (const text of [
      '内部错误', '实时转写引擎', '最后观测到的步骤', '操作成功和出错的时间', '错误类别',
      '不包含音频、录制文件、转写内容', '公开的 GitHub', '在提交 issue 前上传', 'test-version',
    ]) expect(chinese).toContain(text)
    act(() => root.root.findByProps({ role: 'radio', lang: 'en' }).props.onClick())
    const english = JSON.stringify(root.toJSON())
    expect(english).toContain('the live transcription engine, last observed step, success and error times, and error category.')
    expect(english).toContain('the ZIP stays local until you choose it as an attachment, which uploads it before issue submission.')
    expect(english).toContain('credentials, usernames, hostnames, or device names.')
    for (const action of [choosePath, open, save, dismiss, resolved]) expect(action).not.toHaveBeenCalled()
    await act(async () => root.root.findAllByType('button').find(button => button.children.includes('Ignore'))!.props.onClick())
    expect(dismiss).toHaveBeenCalledTimes(1)
    expect(resolved).toHaveBeenCalledTimes(1)
    for (const action of [choosePath, open, save]) expect(action).not.toHaveBeenCalled()
  } finally {
    act(() => root.unmount())
  }
})
