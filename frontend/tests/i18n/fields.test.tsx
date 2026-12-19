import React from 'react'
import { act } from 'react-test-renderer'
import { expect, mock, test } from 'bun:test'
import { renderLocalized } from './render'

// Keep the real input, draft, selection and button logic; omit the DOM portals.
const wrap = ({ children }: { children: React.ReactNode }) => <>{children}</>
const popoverContent = ({ children }: React.PropsWithChildren<{ onEscapeKeyDown: (event: KeyboardEvent) => void }>) => <>{children}</>
mock.module('@/components/ui/popover', () => ({ Popover: wrap, PopoverContent: popoverContent, PopoverTrigger: wrap }))
mock.module('@/components/ui/command', () => ({
  Command: wrap, CommandList: wrap, CommandGroup: wrap, CommandEmpty: wrap, CommandSeparator: () => null,
  CommandInput: (props: any) => <input {...props} />,
  CommandItem: ({ children, onSelect }: any) => <button onClick={onSelect}>{children}</button>,
}))
mock.module('@radix-ui/react-dialog', () => ({
  Root: wrap, Portal: wrap, Overlay: 'aside', Content: 'section', Close: 'button',
  Title: 'h2', Description: 'p', Trigger: wrap,
}))
mock.module('@/components/ui/select', () => ({
  Select: (props: any) => <select value={props.value} onChange={props.onValueChange}>{props.children}</select>,
  SelectTrigger: wrap, SelectValue: () => null, SelectContent: wrap, SelectItem: 'option',
}))
const toast = { success: mock((_text: string) => {}), error: mock((_text: string) => {}) }
const invoke = mock(async (_command: string, _args: unknown) => {})
mock.module('sonner', () => ({ toast }))
mock.module('@tauri-apps/api/core', () => ({ invoke }))
mock.module('@/hooks/usePlatform', () => ({ useIsLinux: () => false }))
const { TimePicker } = await import('../../src/components/ui/time-picker')
const { EditableTitle } = await import('../../src/components/ui/editable-title')
const { Combobox } = await import('../../src/components/ui/combobox')
const { DialogContent } = await import('../../src/components/ui/dialog')
const { ConfirmDialog } = await import('../../src/components/ui/confirm-dialog')
const { TemplateEditorModal } = await import('../../src/components/MeetingDetails/TemplateEditorModal')
const { PermissionWarning } = await import('../../src/components/PermissionWarning')

const key = (key: string, isComposing = false, keyCode = 0) =>
  ({ key, keyCode, nativeEvent: { isComposing }, preventDefault: mock(() => {}) })

function escapePrevented(handle: (event: KeyboardEvent) => void, flags = {}) {
  const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape', ...flags }) as KeyboardEvent
  act(() => handle(event))
  return event.defaultPrevented
}

test('dialog Escape respects composition, the caller’s processing lock and ordinary dismissal', () => {
  let busy = true
  const handle = mock((event: KeyboardEvent) => { if (busy) event.preventDefault() })
  const { root, change } = renderLocalized(<DialogContent onEscapeKeyDown={handle}><input /></DialogContent>)
  const onEscape = () => root.findByType('section').props.onEscapeKeyDown
  const label = root.findByProps({ className: 'sr-only' })
  expect(label.children).toEqual(['Close'])
  expect(escapePrevented(onEscape(), { isComposing: true })).toBe(true)
  change('zh-CN')
  expect(label.children).toEqual(['关闭'])
  expect(escapePrevented(onEscape(), { isComposing: false, keyCode: 229 })).toBe(true)
  expect(handle).not.toHaveBeenCalled()
  expect(escapePrevented(onEscape())).toBe(true)
  busy = false
  expect(escapePrevented(onEscape())).toBe(false)
  expect(handle).toHaveBeenCalledTimes(2)
})

test('time validation, active option and typed HH:MM survive a language change', () => {
  const onChange = mock((_value: string) => {})
  const { root, text, change } = renderLocalized(<TimePicker value="" onChange={onChange} />)
  const field = () => root.findByType('input').props
  expect(text()).toContain('Pick a time')
  act(() => field().onChange({ target: { value: '26:12' } }))
  expect(text()).toContain('Not a time')
  change('zh-CN')
  expect(text()).toContain('选择时间')
  expect(field()['aria-label']).toBe('输入时间')
  const onEscape = root.findByType(popoverContent).props.onEscapeKeyDown
  expect(escapePrevented(onEscape, { keyCode: 229 })).toBe(true)
  expect(escapePrevented(onEscape)).toBe(false)
  expect(field().value).toBe('26:12')
  expect(root.findByProps({ id: field()['aria-describedby'] }).children).toEqual(['时间无效'])
  act(() => field().onKeyDown(key('Enter')))
  expect(onChange).not.toHaveBeenCalled()
  act(() => field().onChange({ target: { value: '21:37' } }))
  expect(field()['aria-invalid']).toBe(false)
  const active = field()['aria-activedescendant']
  change('en')
  expect(field()['aria-activedescendant']).toBe(active)
  expect(field().value).toBe('21:37')
  act(() => field().onKeyDown(key('Enter', true)))
  expect(onChange).not.toHaveBeenCalled()
  act(() => field().onKeyDown(key('Enter')))
  expect(onChange.mock.calls).toEqual([['21:37']])
})

test('renaming keeps literal titles and ignores keys owned by the input method', async () => {
  Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, value: () => 0 })
  const title = 'Meeting · 周三 {label} $&'
  const onCommit = mock((_draft: string) => false)
  const { root, change } = renderLocalized(<EditableTitle value={title} onCommit={onCommit} />)
  expect(root.findByType('button').props['aria-label']).toBe(`Title: ${title}. Click to rename`)
  change('zh-CN')
  expect(root.findByType('button').props['aria-label']).toBe(`标题：${title}。点击重命名`)
  act(() => root.findByType('button').props.onClick())
  const field = () => root.findByType('input').props
  expect(field()['aria-label']).toBe('标题')
  const draft = '未保存 {name} $&'
  act(() => field().onChange({ target: { value: draft } }))
  for (const event of [key('Enter', true), key('Enter', false, 229), key('Escape', true)]) {
    act(() => field().onKeyDown(event))
  }
  change('en')
  expect(field().value).toBe(draft)
  expect(onCommit).not.toHaveBeenCalled()
  await act(async () => field().onKeyDown(key('Enter')))
  expect(onCommit.mock.calls).toEqual([[draft]])
  expect(field().value).toBe(draft)
  act(() => field().onKeyDown(key('Escape')))
  expect(root.findByType('h1').children).toEqual([title])
})

test('search and create labels change around the same typed query and selected ID', async () => {
  const query = '小林 {query} $&'
  const option = { label: query, value: 'contact-id' }
  const onCreate = mock(async (_name: string) => option)
  const onChange = mock((_value: string | null, _option?: unknown) => {})
  const { root, text, change } = renderLocalized(<Combobox options={[]} value={null} onChange={onChange} onCreate={onCreate} />)
  expect(text()).toContain('Select…')
  act(() => root.findByType('input').props.onValueChange(query))
  change('zh-CN')
  const onEscape = root.findByType(popoverContent).props.onEscapeKeyDown
  expect(escapePrevented(onEscape, { isComposing: true })).toBe(true)
  expect(escapePrevented(onEscape)).toBe(false)
  expect(root.findByType('input').props.value).toBe(query)
  expect(text()).toContain(`创建“${query}”`)
  expect(onCreate).not.toHaveBeenCalled()
  await act(async () => root.findAllByType('button').at(-1)!.props.onClick())
  expect(onCreate.mock.calls).toEqual([[query]])
  expect(onChange.mock.calls).toEqual([[option.value, option]])
})

test('a pending confirmation remains disabled without repeating the action', async () => {
  let finish!: () => void
  const onConfirm = mock(() => new Promise<void>(resolve => { finish = resolve }))
  const closed = mock((_open: boolean) => {})
  const { button, change } = renderLocalized(<ConfirmDialog open onOpenChange={closed} onConfirm={onConfirm} title="原文" />)
  act(() => { void button('Confirm').props.onClick() })
  change('zh-CN')
  expect(button('确认').props.disabled).toBe(true)
  expect(button('取消').props.disabled).toBe(true)
  expect(closed).not.toHaveBeenCalled()
  await act(async () => finish())
  expect(onConfirm).toHaveBeenCalledTimes(1)
  expect(closed.mock.calls).toEqual([[false]])
})

test('a Chinese-only template name saves with an opaque ID and unchanged section data once', async () => {
  let finish!: () => void
  invoke.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve }))
  const close = mock(() => {})
  const { root, change, button, text } = renderLocalized(
    <TemplateEditorModal editId={null} opener={{ focus() {} } as HTMLButtonElement} availableTemplates={[]} onClose={close} />,
    'zh-CN',
  )
  const name = '客户访谈'
  const description = '原文 {name} $&'
  const title = '保留标题'
  const instruction = '逐字保留 “You” 和时间戳。'
  const item_format = '| 人员 |\n| --- |'
  const inputs = root.findAllByType('input')
  const areas = root.findAllByType('textarea')
  act(() => inputs[0].props.onChange({ target: { value: name } }))
  act(() => inputs[1].props.onChange({ target: { value: description } }))
  act(() => inputs[2].props.onChange({ target: { value: title } }))
  act(() => root.findByType('select').props.onChange('table'))
  act(() => areas[1].props.onChange({ target: { value: item_format } }))
  await act(async () => button('保存模板').props.onClick())
  expect(text()).toContain('请为每个部分填写标题和写作说明')
  expect(invoke).not.toHaveBeenCalled()
  expect(escapePrevented(root.findByType('section').props.onEscapeKeyDown, { isComposing: true })).toBe(true)
  expect(close).not.toHaveBeenCalled()
  expect(root.findAllByType('option').map(option => option.children[0])).toEqual(['列表', '段落', '表格', '单行'])
  change('en')
  expect(text()).toContain('Give every section a title')
  act(() => areas[0].props.onChange({ target: { value: instruction } }))
  change('zh-CN')
  change('en')
  expect(areas[0].props.value).toBe(instruction)
  act(() => { void button('Save template').props.onClick() })
  change('zh-CN')
  expect(button('保存模板').props.disabled).toBe(true)
  expect(invoke).toHaveBeenCalledTimes(1)
  const [command, args] = invoke.mock.calls[0]
  expect(command).toBe('api_save_custom_template')
  expect(args).toMatchObject({ templateId: expect.stringMatching(/^custom_\d+(-\d+){3}$/), editing: false })
  expect(JSON.parse((args as { templateJson: string }).templateJson)).toEqual({
    name, description, sections: [{ title, instruction, format: 'table', item_format }],
  })
  await act(async () => finish())
  expect(toast.success.mock.calls).toEqual([['模板已保存']])
  expect(close).toHaveBeenCalledTimes(1)
  invoke.mockClear()
})

test('macOS permission warning preserves the capture limitation and exact settings links', async () => {
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mac' }, configurable: true })
  const check = mock(() => {})
  const { text, change, button } = renderLocalized(
    <PermissionWarning hasMicrophone hasSystemAudio={false} systemAudioPermission="denied" onRecheck={check} />,
  )
  expect(text()).toContain('the other side of the call won’t be captured.')
  change('zh-CN')
  expect(text()).toContain('不会捕获通话对方的音频')
  expect(text()).toContain('已为 Meetily 关闭音频采集')
  expect(invoke).not.toHaveBeenCalled()
  expect(check).not.toHaveBeenCalled()
  await act(async () => button('音频采集设置').props.onClick())
  expect(invoke.mock.calls).toEqual([['open_system_settings', { preferencePane: 'Privacy_AudioCapture' }]])
})
