import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import type { MeetingDocumentProps } from '../../src/components/meeting/MeetingDocument';

function paragraph(text: string) {
  return [{
    id: 'line-1', type: 'paragraph', props: {}, children: [],
    content: text ? [{ type: 'text', styles: {}, text }] : [],
  }];
}
type Blocks = ReturnType<typeof paragraph>;
type Notes = { markdown: string | null; json: Blocks | null };
type Write = Notes & { meetingId: string };
const notes = (text: string) => ({ markdown: text, json: paragraph(text) });
const rows = new Map<string, Notes>();
const writes: Write[] = [];
const alerts: Array<{ label: string; onClick: () => void }> = [];
const dismissed: Array<string | number> = [];
let read: (id: string, strict: boolean) => Promise<Notes | null>;
let remove: (id: string) => Promise<void>;
let save: (write: Write) => Promise<void>;
let parse: (markdown: string) => Promise<Blocks>;
let convert: (blocks: Blocks) => Promise<string>;

// Keep the production MeetingDocument, NotesEditor, debounce and IPC wrappers.
// Simulate BlockNote's synchronous edit/replace events and async conversion.
class Editor {
  constructor(public document = paragraph('')) {}
  private changes = new Set<() => void>();
  onChange(fn: () => void) {
    this.changes.add(fn);
    return () => { this.changes.delete(fn); };
  }
  replaceBlocks(_old: Blocks, next: Blocks) {
    this.document = next;
    this.changes.forEach(fn => fn());
  }
  tryParseMarkdownToBlocks(text: string) { return parse(text); }
  blocksToMarkdownLossy(blocks: Blocks) { return convert(blocks); }
}
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>;
const Tabs = ({ children }: React.PropsWithChildren) => <>{children}</>;
const hide = () => null;
const View = () => null;
mock.module('sonner', () => ({ toast: {
  error: (_: string, options?: { action?: typeof alerts[number] }) => {
    if (options?.action) alerts.push(options.action);
    return alerts.length;
  },
  dismiss: (id: number | string) => dismissed.push(id),
  success: hide,
} }));
mock.module('@/lib/analytics', () => ({ default: { trackMeetingDeleted: hide } }));
mock.module('@blocknote/react', () => ({
  useCreateBlockNote: ({ initialContent }: { initialContent?: Blocks }) =>
    React.useMemo(() => new Editor(initialContent), []),
  GridSuggestionMenuController: hide, SuggestionMenuController: hide,
}));
mock.module('@blocknote/shadcn', () => ({ BlockNoteView: View }));
mock.module('@/components/editor/blocknote-menus', () => ({
  BlockNoteLayerProvider: wrap, blockNoteMenus: {}, useBlockNoteLayer: () => null,
}));
mock.module('@/lib/app-theme', () => ({ themeInfo: () => ({ dark: false }), useAppTheme: () => ['vanilla'] }));
mock.module('@/components/ui/tabs', () => ({ Tabs, TabsContent: wrap, TabsList: hide, TabsTrigger: hide }));
mock.module('@/components/ui/popover', () => ({ Popover: hide, PopoverContent: hide, PopoverTrigger: hide }));
mock.module('@/components/ui/select', () => ({
  Select: hide, SelectContent: hide, SelectItem: hide, SelectTrigger: hide, SelectValue: hide,
}));
mock.module('@/components/ui/dialog', () => ({
  Dialog: hide, DialogContent: hide, DialogDescription: hide, DialogFooter: hide, DialogHeader: hide, DialogTitle: hide,
}));
mock.module('@/components/actions/ActionItemsList', () => ({ ActionItemsList: hide }));
mock.module('@/components/chat/ChatThread', () => ({ ChatThread: hide }));
mock.module('@/components/LanguagePickerPopover', () => ({ LanguagePickerPopover: hide }));
mock.module('@/components/ModelSettingsModal', () => ({ ModelSettingsModal: hide }));
mock.module('@/lib/summary-language-preferences', () => ({
  readMeetingSummaryLanguage: async () => ({ language: null }), saveMeetingSummaryLanguage: async () => {},
}));
const { MeetingDocument } = await import('../../src/components/meeting/MeetingDocument');
const { deleteMeetings } = await import('../../src/lib/meeting-actions');

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
let root: ReactTestRenderer;
const timers = new Map<number, { ms: number; fire: () => void }>();
beforeEach(() => {
  timers.clear();
  let id = 0;
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: Object.assign(new EventTarget(), {
      setTimeout(fire: () => void, ms: number) { timers.set(++id, { ms, fire }); return id; },
      clearTimeout(key: number) { timers.delete(key); },
    }),
  });
  rows.clear();
  writes.length = alerts.length = dismissed.length = 0;
  parse = async text => paragraph(text);
  convert = async blocks => blocks[0].content[0]?.text ?? '';
  read = async id => rows.get(id) ?? null;
  remove = async () => {};
  save = async () => {};
  mockIPC(async (command, args) => {
    const write = args as Write;
    if (command === 'api_list_action_items') return [];
    if (command === 'api_delete_meeting') {
      await remove(write.meetingId);
      rows.delete(write.meetingId);
      return { status: 'success' };
    }
    if (command === 'api_get_meeting_notes') {
      const saved = await read(write.meetingId, (args as { forEdit?: boolean }).forEdit === true);
      return saved && {
        updatedAt: '2026-01-01',
        ...(saved.json && { json: saved.json }),
        ...(saved.markdown && { markdown: saved.markdown }),
      };
    }
    if (command !== 'api_save_meeting_notes') throw new Error(`Unexpected IPC: ${command}`);
    writes.push(write);
    await save(write);
    rows.set(write.meetingId, { markdown: write.markdown, json: write.json });
  });
  root = create(<></>);
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

const tick = (ms = 800) => act(async () => {
  for (const [id, timer] of [...timers]) {
    if (timer.ms > ms) continue;
    timers.delete(id);
    timer.fire();
  }
});
async function open(meetingId: string, settle = true) {
  const noop = () => {};
  const props: MeetingDocumentProps = {
    meetingId, aiSummary: null, actionSource: null, summaryStatus: 'idle', summaryError: null,
    summaryUserEdited: false, onSummaryEdited: noop, onSummaryChange: noop, statusMessage: () => '',
    templates: [], selectedTemplate: '', onTemplateSelect: noop, onManageTemplates: noop,
    transcript: [], hasTranscript: false, onSeek: noop, statusUnavailable: false, onRetryStatus: noop,
    modelConfig: { provider: 'ollama', model: 'fixture', whisperModel: 'base' },
    setModelConfig: noop, onSaveModelConfig: async () => {},
    onGenerate: noop, onRegenerate: async () => {}, onStop: noop,
    regenerateRequest: null, onRegenerateRequestHandled: noop,
  };
  await act(async () => root.update(<MeetingDocument {...props} />));
  if (settle) await tick(60);
}
// The meeting-details route unmounts PageContent until matching metadata arrives.
const leave = () => act(async () => root.update(<></>));
const editor = () => root.root.findByType(View).props.editor as Editor;
const type = (text: string) => act(async () => editor().replaceBlocks(editor().document, paragraph(text)));
const status = () => root.root.findAllByType('section')[0].findAllByType('span').flatMap(node => node.children);
const retry = () => act(async () => root.root.findAllByType('section')[0].findByType('button').props.onClick());
const switchTab = (tab: string) => act(async () => root.root.findByType(Tabs).props.onValueChange(tab));
const erase = (id: string) => act(async () => { await deleteMeetings([id]); });

test('reopening before the navigation flush commits keeps the last edit and leaves the next meeting independent', async () => {
  const first = deferred();
  rows.set('a', notes('Plan'));
  rows.set('b', notes('Budget'));
  save = async ({ meetingId }) => { if (meetingId === 'a') await first.promise; };
  await open('a');
  await type('Plan: ship Friday');
  await leave();
  await open('b');
  expect(editor().document).toEqual(paragraph('Budget'));
  await type('Budget approved');
  await leave();
  await open('a');
  expect(editor().document).toEqual(paragraph('Plan: ship Friday'));
  expect(status()).toContain('Saving…');
  await act(async () => first.resolve());
  expect(editor().document).toEqual(paragraph('Plan: ship Friday'));
  expect(rows.get('b')).toEqual(notes('Budget approved'));
  expect(writes).toHaveLength(2);
});

test('changing the meeting prop retires old reads and flushes the previous debounce only to its owner', async () => {
  const oldRead = deferred<Notes>();
  read = async id => id === 'loading' ? oldRead.promise : notes(`Plan ${id}`);
  await open('loading');
  await open('first');
  await type('Plan for first');
  await open('second');
  await act(async () => oldRead.resolve(notes('Stale')));
  await tick();
  expect(editor().document).toEqual(paragraph('Plan second'));
  expect(writes).toEqual([{ meetingId: 'first', ...notes('Plan for first') }]);
  expect(status()).toEqual([]);
});

test('a slow first save cannot overwrite a newer edit after its own debounce expires', async () => {
  const first = deferred();
  save = async () => { if (writes.length === 1) await first.promise; };
  await open('slow');
  await type('Draft');
  await tick();
  await type('Final decision');
  await tick();
  const before = status();
  await act(async () => first.resolve());
  expect(rows.get('slow')).toEqual(notes('Final decision'));
  expect(before).not.toContain('Saved');
  expect(status()).toContain('Saved');
});

test('an earlier success cannot claim a newer, still outstanding save has succeeded', async () => {
  const first = deferred();
  const second = deferred();
  save = async () => writes.length === 1 ? first.promise : second.promise;
  await open('ack');
  await type('First');
  await tick();
  await type('Second');
  await tick();
  await act(async () => first.resolve());
  const before = status();
  await act(async () => second.resolve());
  expect(before).not.toContain('Saved');
  expect(status()).toContain('Saved');
});

test('a failed older save cannot lose or flag the latest edit made on a fast reopen', async () => {
  const first = deferred();
  save = async () => { if (writes.length === 1) await first.promise; };
  await open('again');
  await type('Draft');
  await leave();
  await open('again');
  await type('Decision');
  await type('Decision: proceed');
  await leave();
  expect(writes).toHaveLength(1);
  await act(async () => first.reject(new Error('Temporary failure')));
  expect(alerts).toEqual([]);
  expect(writes.map(write => write.markdown)).toEqual(['Draft', 'Decision: proceed']);
  expect(rows.get('again')).toEqual(notes('Decision: proceed'));
  // Once committed, the row, not a cached draft, owns future visits.
  rows.set('again', notes('Updated after commit'));
  await open('again');
  expect(editor().document).toEqual(paragraph('Updated after commit'));
});

test('a failed write retains the draft across navigation and offers a retry without another keystroke', async () => {
  rows.set('retry', notes('Initial'));
  save = async () => { throw new Error('Disk full'); };
  await open('retry');
  await type('Decision: renew');
  await tick();
  expect(status()).toContain('Not saved');
  expect(editor().document).toEqual(paragraph('Decision: renew'));
  await leave();
  save = async () => {};
  await open('retry');
  expect(editor().document).toEqual(paragraph('Decision: renew'));
  await retry();
  expect(rows.get('retry')).toEqual(notes('Decision: renew'));
  expect(status()).toContain('Saved');
  expect(writes).toHaveLength(2);
});

test('a clear that fails after leaving stays cleared on reopen and retries only in that meeting', async () => {
  const failed = deferred();
  rows.set('clear', notes('Remove me'));
  save = () => failed.promise;
  await open('clear');
  await type('');
  await leave();
  await open('other');
  await act(async () => failed.reject(new Error('Busy')));
  expect(alerts).toHaveLength(1);
  expect(status()).toEqual([]);
  expect(rows.get('clear')).toEqual(notes('Remove me'));
  await leave();
  await open('clear');
  expect(editor().document).toEqual(paragraph(''));
  expect(status()).toContain('Not saved');
  save = async () => {};
  await retry();
  expect(writes).toEqual(Array(2).fill({ meetingId: 'clear', markdown: null, json: null }));
  expect(rows.get('clear')).toEqual({ markdown: null, json: null });
});

test('retrying a background failure leaves the currently open editor and its draft alone', async () => {
  save = async () => { throw new Error('Disk full'); };
  await open('away');
  await type('Original meeting');
  await leave();
  await open('here');
  await type('Current meeting');
  save = async () => {};
  expect(alerts[0].label).toBe('Retry save');
  await act(async () => alerts[0].onClick());
  expect(rows.get('away')).toEqual(notes('Original meeting'));
  expect(rows.has('here')).toBe(false);
  expect(status()).toContain('Saving…');
  await tick();
  expect(rows.get('here')).toEqual(notes('Current meeting'));
});

test('a failed read never opens a blank editable document over stored notes', async () => {
  read = async () => { throw new Error('Read failed'); };
  await open('read');
  expect(root.root.findAllByType(View)).toHaveLength(0);
  read = async () => notes('Previously saved');
  await retry();
  expect(editor().document).toEqual(paragraph('Previously saved'));
  expect(writes).toEqual([]);
});

test('Markdown-only notes finish loading before editing, and hydration does not write anything', async () => {
  const loading = deferred<Blocks>();
  read = async () => ({ markdown: 'Original', json: null });
  parse = () => loading.promise;
  await open('legacy');
  const editable = root.root.findAllByType(View).some(node => node.props.editable);
  if (editable) await type('Typed before load');
  await act(async () => loading.resolve(paragraph('Original')));
  await tick();
  expect(editable).toBe(false);
  expect(editor().document).toEqual(paragraph('Original'));
  expect(writes).toEqual([]);
});

test('failed Markdown imports can be retried without replacing the original with a blank page', async () => {
  read = async () => ({ markdown: 'Existing decision', json: null });
  parse = async () => { throw new Error('Parser unavailable'); };
  await open('import');
  expect(root.root.findAllByType(View)).toHaveLength(0);
  parse = async text => paragraph(text);
  await retry();
  expect(editor().document).toEqual(paragraph('Existing decision'));
  expect(writes).toEqual([]);
});

test('the first edit after the editor appears is saved, even when leaving immediately', async () => {
  await open('quick', false);
  await type('Send proposal');
  await leave();
  expect(rows.get('quick')).toEqual(notes('Send proposal'));
});

test('conversion results always belong to the same revision as the saved blocks', async () => {
  const first = deferred<string>();
  convert = async blocks => blocks[0].content[0].text === 'Old' ? first.promise : 'New';
  await open('convert');
  await type('Old');
  await type('New');
  await act(async () => first.resolve('Old'));
  await tick();
  expect(writes).toEqual([{ meetingId: 'convert', ...notes('New') }]);
});

test('an edit is already unsaved and available on reopen while its conversion is pending', async () => {
  const delayed = deferred<string>();
  await open('pending');
  await type('Original');
  await tick();
  expect(status()).toContain('Saved');
  convert = () => delayed.promise;
  await type('Intermediate');
  expect(status()).toContain('Saving…');
  await leave();
  await open('pending');
  expect(editor().document).toEqual(paragraph('Intermediate'));
  convert = async () => 'Final';
  await type('Final');
  await tick();
  await act(async () => delayed.resolve('Intermediate'));
  await tick();
  expect(writes.map(write => write.markdown)).toEqual(['Original', 'Final']);
  expect(rows.get('pending')).toEqual(notes('Final'));
});

test('failed Markdown conversion cannot turn a nonempty first edit into a clear', async () => {
  await open('blocks');
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    convert = async () => { throw new Error('No renderer'); };
    await type('Keep these blocks');
  } finally {
    log.mockRestore();
  }
  await tick();
  expect(rows.get('blocks')).toEqual(notes('Keep these blocks'));
});

test('a rich block without Markdown is still part of the document', async () => {
  await open('rich');
  const image = [{ ...paragraph('')[0], type: 'image', props: { url: 'fixture.png' } }];
  convert = async () => '';
  await act(async () => editor().replaceBlocks(editor().document, image));
  await leave();
  await open('rich');
  expect(editor().document).toEqual(image);
  expect(rows.get('rich')).toEqual({ markdown: null, json: image });
});

test('deliberate deletion saves an empty row and never restores the old text', async () => {
  rows.set('empty', notes('Erase this'));
  await open('empty');
  await type('');
  await leave();
  await open('empty');
  expect(editor().document).toEqual(paragraph(''));
  expect(writes).toEqual([{ meetingId: 'empty', markdown: null, json: null }]);
});

test('a damaged JSON-only row must not look cleared to the editor; a readable fallback remains editable', async () => {
  // Native best-effort reads suppress the parse error and omit both fields.
  read = async (_, strict) => {
    if (strict) throw new Error('Unreadable saved notes.');
    return { markdown: null, json: null };
  };
  await open('damaged');
  expect(root.root.findAllByType(View)).toHaveLength(0);
  read = async () => ({ markdown: 'Recovered from Markdown', json: null });
  await retry();
  expect(editor().document).toEqual(paragraph('Recovered from Markdown'));
  expect(writes).toEqual([]);
});

test('invalid block shapes cannot load as blank; legacy partial blocks and an empty array still open', async () => {
  read = async () => ({ markdown: null, json: { broken: true } as unknown as Blocks });
  await open('object');
  expect(root.root.findAllByType(View)).toHaveLength(0);
  read = async () => ({ markdown: 'Backup', json: [null] as unknown as Blocks });
  await retry();
  expect(editor().document).toEqual(paragraph('Backup'));
  read = async () => ({ markdown: null, json: [{ content: 'Legacy' }] as unknown as Blocks });
  await open('partial');
  expect(editor().document as unknown[]).toEqual([{ content: 'Legacy' }]);
  read = async () => ({ markdown: null, json: [] });
  await open('empty-array');
  expect(editor().document).toEqual(paragraph(''));
  expect(writes).toHaveLength(0);
});

test('a failed write while Ask AI covers the mounted editor warns once and retries after leaving', async () => {
  const held = deferred();
  save = () => held.promise;
  await open('ask');
  await type('Follow up');
  await tick();
  await switchTab('ask');
  await act(async () => held.reject(new Error('Disk full')));
  expect(alerts).toHaveLength(1);
  await leave();
  expect(alerts).toHaveLength(1);
  save = async () => {};
  await act(async () => alerts[0].onClick());
  await open('ask');
  expect(rows.get('ask')).toEqual(notes('Follow up'));
  expect(status()).not.toContain('Saving…');
  expect(writes).toHaveLength(2);
});

test('an inline failure becomes actionable on hiding; later typing supersedes its notification', async () => {
  save = async () => { throw new Error('Busy'); };
  await open('hidden-after');
  await type('Unsent');
  await tick();
  expect(alerts).toHaveLength(0);
  await switchTab('ask');
  expect(alerts).toHaveLength(1);
  await switchTab('notes');
  save = async () => {};
  await type('Newer');
  expect(dismissed).toHaveLength(1);
  await act(async () => alerts[0].onClick());
  expect(writes).toHaveLength(1);
  await tick();
  expect(status()).toContain('Saved');
  expect(alerts).toHaveLength(1);
});

test('confirmed delete retires a pending debounce before navigation, and ignores a stale editor callback', async () => {
  await open('deleted');
  await type('Pending');
  const stale = editor();
  await erase('deleted');
  await act(async () => stale.replaceBlocks(stale.document, paragraph('Late event')));
  await leave();
  await tick();
  expect(writes).toHaveLength(0);
  expect(alerts).toHaveLength(0);
});

test('deletion during a pending read, conversion or write suppresses late callbacks and queued work', async () => {
  const fetching = deferred<Notes>();
  read = () => fetching.promise;
  await open('reading');
  await erase('reading');
  await act(async () => fetching.resolve(notes('Too late')));
  expect(root.root.findAllByType(View)).toHaveLength(0);

  read = async () => null;
  const markdown = deferred<string>();
  convert = () => markdown.promise;
  await open('converting');
  await type('In conversion');
  await leave();
  await erase('converting');
  await act(async () => markdown.resolve('In conversion'));
  expect(writes).toHaveLength(0);

  convert = async blocks => blocks[0].content[0].text;
  const pending = deferred();
  save = () => pending.promise;
  await open('writing');
  await type('In flight');
  await tick();
  await type('Queued');
  await erase('writing');
  await leave();
  await act(async () => pending.reject(new Error('Meeting not found')));
  expect(writes.map(w => w.markdown)).toEqual(['In flight']);
  expect(alerts).toHaveLength(0);
});

test('a deleted background draft cannot be retried, even by an old toast in a partially failed batch', async () => {
  save = async () => { throw new Error('Disk full'); };
  for (const id of ['removed', 'remains']) {
    await open(id);
    await type(id);
    await leave();
  }
  const log = spyOn(console, 'error').mockImplementation(() => {});
  try {
    remove = async id => { if (id === 'remains') throw new Error('Locked'); };
    await deleteMeetings(['removed', 'remains']);
  } finally {
    log.mockRestore();
  }
  expect(dismissed).toHaveLength(1);
  save = async () => {};
  await act(async () => alerts[0].onClick());
  await open('removed');
  expect(editor().document).toEqual(paragraph(''));
  await open('remains');
  expect(editor().document).toEqual(paragraph('remains'));
  expect(status()).toContain('Not saved');
  await retry();
  expect(writes.map(w => w.meetingId)).toEqual(['removed', 'remains', 'remains']);
  expect(rows.get('remains')).toEqual(notes('remains'));
});
