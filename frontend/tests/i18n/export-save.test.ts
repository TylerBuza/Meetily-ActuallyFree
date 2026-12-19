import { afterEach, beforeEach, expect, mock, setSystemTime, test } from 'bun:test'
import { setCurrentLocale } from '../../src/i18n/translate'
import { exportSummaryAs } from '../../src/lib/exportSummary'

const name = '项目 Sync 01'
const markdown = '# 计划\n\n[00:03] **You + 林:** {name} $&'
const text = '计划\n\n[00:03] You + 林: {name} $&'
const exportedAt = '2026-09-29T07:30:00.000Z'
const save = mock(async (_options: unknown): Promise<string | null> => null)
const write = mock((_path: string, _bytes: Uint8Array) => {})

// Exercise both plugins. Tauri's mockIPC drops the header containing the
// selected path, so intercept invoke at the window boundary to check it too.
async function invoke(command: string, args: unknown, options?: { headers: { path: string } }) {
  if (command === 'plugin:dialog|save') return save((args as { options: unknown }).options)
  if (command === 'plugin:fs|write_file' && options && args instanceof Uint8Array) {
    return write(decodeURIComponent(options.headers.path), args)
  }
  throw new Error(`Unexpected command: ${command}`)
}

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: { invoke } } })
  save.mockClear()
  write.mockClear()
})

afterEach(() => {
  setSystemTime()
  setCurrentLocale('en')
  Reflect.deleteProperty(globalThis, 'window')
})

test('each native filter uses the current language and its original filename and extension; cancel never writes', async () => {
  for (const [format, ext, en, zh] of [
    ['markdown', 'md', 'Markdown', 'Markdown'], ['pdf', 'pdf', 'PDF', 'PDF'],
    ['docx', 'docx', 'Word document', 'Word 文档'], ['json', 'json', 'JSON', 'JSON'],
    ['txt', 'txt', 'Text', '文本'],
  ] as const) {
    for (const locale of ['en', 'zh-CN'] as const) {
      setCurrentLocale(locale)
      expect(await exportSummaryAs(format, markdown, name)).toBe(false)
      expect(save.mock.calls.at(-1)).toEqual([{
        defaultPath: `Sync_01.${ext}`,
        filters: [{ name: locale === 'en' ? en : zh, extensions: [ext] }],
      }])
    }
  }
  expect(save).toHaveBeenCalledTimes(10)
  expect(write).not.toHaveBeenCalled()
})

test('changing language with a picker open keeps its selection and the exact text, Markdown and JSON bytes', async () => {
  setSystemTime(new Date(exportedAt))
  const json = JSON.stringify({ app: 'Meetily - Actually Free', title: name, exportedAt, markdown, text }, null, 2)
  const path = '测试目录/另存为 {name} $&'
  for (const [format, selected, destination, content] of [
    ['txt', path, `${path}.txt`, text],
    ['markdown', `${path}.MD`, `${path}.MD`, markdown],
    ['json', `${path}.json`, `${path}.json`, json],
  ] as const) {
    let choose!: (file: string) => void
    save.mockImplementationOnce(() => new Promise(resolve => { choose = resolve }))
    setCurrentLocale('zh-CN')
    const pending = exportSummaryAs(format, markdown, name)
    setCurrentLocale('en')
    expect(write).not.toHaveBeenCalled()
    choose(selected)
    expect(await pending).toBe(true)
    expect(write.mock.calls).toEqual([[destination, new TextEncoder().encode(content)]])
    write.mockClear()
  }
  expect(save).toHaveBeenCalledTimes(3)
})
