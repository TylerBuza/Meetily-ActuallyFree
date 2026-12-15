import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { MeetingDocumentProps } from '../../src/components/meeting/MeetingDocument';
import type { SummarySnapshot } from '../../src/lib/summary-watch';

// Hold the acknowledgements, not the React effects. SQLite may have already
// committed when the user types, changes views, or sees the next completion.
const finish = new Map<string, (accepted: boolean) => void>();
const changes: Array<[unknown, string]> = [];
const saves: unknown[] = [];
const reads: string[] = [];
const attempts: string[] = [];
const stripped = { markdown: 'old', original_markdown: 'old\n## Action items\n- Send terms' };
const synced: SummarySnapshot = {
  meeting_id: 'm', process_id: 'old', status: 'completed', userEdited: false, actionVersion: null, data: stripped,
};
let read: () => Promise<SummarySnapshot>;
let list: () => Promise<unknown[]>;
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: any) => {
  if (command === 'api_list_action_items') return list();
  if (command === 'api_get_meeting_notes') return null;
  if (command === 'api_get_summary') {
    reads.push(args.meetingId);
    return read();
  }
  if (command === 'api_sync_ai_action_items') {
    attempts.push(args.expectedVersion);
    return new Promise<boolean>(resolve => finish.set(args.expectedVersion, resolve));
  }
  if (command === 'api_save_meeting_summary') return saves.push(args);
  throw new Error(`Unexpected command: ${command}`);
} }));
const wrap = ({ children }: any) => <>{children}</>;
const hide = () => null;
const Editor = () => null;
const List = () => null;
mock.module('@/components/ui/tabs', () => ({ Tabs: wrap, TabsContent: wrap, TabsList: hide, TabsTrigger: hide }));
mock.module('@/components/ui/popover', () => ({ Popover: hide, PopoverContent: hide, PopoverTrigger: hide }));
mock.module('@/components/ui/select', () => ({
  Select: hide, SelectContent: hide, SelectItem: hide, SelectTrigger: hide, SelectValue: hide,
}));
mock.module('@/components/ui/dialog', () => ({
  Dialog: hide, DialogContent: hide, DialogDescription: hide, DialogFooter: hide, DialogHeader: hide, DialogTitle: hide,
}));
mock.module('@/components/editor/NotesEditor', () => ({ NotesEditor: Editor }));
mock.module('@/components/actions/ActionItemsList', () => ({ ActionItemsList: List }));
mock.module('@/components/chat/ChatThread', () => ({ ChatThread: hide }));
mock.module('@/components/LanguagePickerPopover', () => ({ LanguagePickerPopover: hide }));
mock.module('@/components/ModelSettingsModal', () => ({ ModelSettingsModal: hide }));
mock.module('@/lib/summary-language-preferences', () => ({
  readMeetingSummaryLanguage: async () => null, saveMeetingSummaryLanguage: async () => {},
}));
const { MeetingDocument } = await import('../../src/components/meeting/MeetingDocument');
const { announceChange } = await import('../../src/lib/workspace-api');

const noop = () => {};
const page = (version: string, meetingId = 'm') => {
  const data = { markdown: `${version}\n## Action items\n- Send terms` };
  const props: MeetingDocumentProps = {
    meetingId, aiSummary: data, summaryStatus: 'completed', summaryUserEdited: false,
    actionSource: { meeting_id: meetingId, status: 'completed', process_id: version, actionVersion: version, data, userEdited: false },
    templates: [], selectedTemplate: '', onTemplateSelect: noop, onManageTemplates: noop,
    transcript: [], hasTranscript: true, onSeek: noop, onSummaryEdited: noop,
    modelConfig: { provider: 'ollama', model: 'fixture', whisperModel: 'base' },
    setModelConfig: noop, onSaveModelConfig: async () => {},
    statusUnavailable: false, onRetryStatus: noop, summaryError: null, statusMessage: () => '',
    onGenerate: noop, onRegenerate: async () => {}, onStop: noop,
    regenerateRequest: null, onRegenerateRequestHandled: noop,
    onSummaryChange: (summary: unknown, source: string) => { changes.push([summary, source]); },
  };
  return <MeetingDocument {...props} />;
};

let root: ReactTestRenderer;
beforeEach(() => {
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: Object.assign(new EventTarget(), { setTimeout, clearTimeout }),
  });
  changes.length = saves.length = reads.length = attempts.length = 0;
  finish.clear();
  read = async () => synced;
  list = async () => [];
});
afterEach(async () => {
  await act(async () => root?.unmount());
  Reflect.deleteProperty(globalThis, 'window');
});

test('backfill commits after snapshot capture but before subscription: the losing view reconciles once', async () => {
  const captured = page('old');
  let loads = 0;
  list = async () => { loads++; return [{ text: 'Send terms' }]; };
  announceChange('actions', { meetingId: 'm', actionVersion: 'old', summary: stripped });
  function View() {
    const [aiSummary, setSummary] = React.useState(captured.props.aiSummary);
    return React.cloneElement(captured, {
      aiSummary,
      onSummaryChange: (value: unknown, source: string) => {
        changes.push([value, source]);
        setSummary(value);
      },
    });
  }
  await act(async () => { root = create(<View />); });
  const editorText = () => root.root.findAllByType(Editor).map(node => node.props.initialMarkdown).filter(Boolean);
  expect(editorText()).toEqual([stripped.original_markdown]);
  expect(root.root.findByType(List).props.items).toEqual([{ text: 'Send terms' }]);
  await act(async () => finish.get('old')!(false));
  expect(editorText()).toEqual(['old']);
  await act(async () => root.update(<View />));
  expect(changes).toEqual([[stripped, 'system']]);
  expect(attempts).toEqual(['old']);
  expect(reads).toEqual(['m']);
  expect(loads).toBe(1);
  expect(saves).toEqual([]);
});

test('a legacy null job ID still requires the matching committed extraction', async () => {
  const captured = page('old');
  read = async () => ({ ...synced, process_id: null, data: JSON.stringify(stripped) });
  await act(async () => {
    root = create(React.cloneElement(captured, {
      actionSource: { ...captured.props.actionSource, process_id: null },
    }));
  });
  await act(async () => finish.get('old')!(false));
  expect(changes).toEqual([[stripped, 'system']]);
  expect(reads).toEqual(['m']);
});

test('a lost write alone cannot adopt pending, edited, unrelated or unconfirmed data', async () => {
  const conflicts: Partial<SummarySnapshot>[] = [
    { meeting_id: 'other' }, { process_id: 'new' }, { process_id: null },
    { status: 'pending' }, { status: 'cancelled' }, { error: 'failed' }, { userEdited: true }, { userEdited: undefined },
    { actionVersion: 'still-extractable' }, { actionVersion: undefined },
    { data: { markdown: 'old' } }, { data: { ...stripped, original_markdown: 'other input' } },
    { data: { ...stripped, markdown: 'different output' } }, { data: { ...stripped, summary_json: [] } },
  ];
  for (const conflict of conflicts) {
    read = async () => ({ ...synced, ...conflict });
    await act(async () => { root = create(page('old')); });
    await act(async () => finish.get('old')!(false));
    await act(async () => announceChange('actions', { meetingId: 'm', actionVersion: 'old', summary: stripped }));
    await act(async () => root.unmount());
  }
  expect(reads).toHaveLength(conflicts.length);
  expect(attempts).toHaveLength(conflicts.length);
  expect(changes).toEqual([]);
  expect(saves).toEqual([]);
});

async function startReconciliation() {
  let release!: (reply: SummarySnapshot) => void;
  read = () => new Promise(resolve => { release = resolve; });
  await act(async () => { root = create(page('old')); });
  await act(async () => finish.get('old')!(false));
  expect(reads).toEqual(['m']);
  return () => act(async () => release(synced));
}

test('typing while the confirmation read is in flight wins before autosave', async () => {
  const resolveRead = await startReconciliation();
  const editor = root.root.findAllByType(Editor).find(node => node.props.initialMarkdown?.startsWith('old'))!;
  await act(async () => editor.props.onChange({ markdown: 'My typing', json: [] }));
  await resolveRead();
  expect(changes).toEqual([[{ markdown: 'My typing', summary_json: [] }, 'user']]);
});

for (const [name, next] of [
  ['regeneration', () => React.cloneElement(page('old'), { summaryStatus: 'regenerating', actionSource: null })],
  ['a newer completion', () => page('new')],
  ['a meeting change', () => page('old', 'other')],
] as const) {
  test(`a confirmation arriving after ${name} cannot update the editor`, async () => {
    const resolveRead = await startReconciliation();
    await act(async () => root.update(next()));
    await resolveRead();
    expect(changes).toEqual([]);
    expect(reads).toEqual(['m']);
  });
}

test('a matching event during the confirmation read settles the view only once', async () => {
  const resolveRead = await startReconciliation();
  await act(async () => announceChange('actions', { meetingId: 'm', actionVersion: 'old', summary: stripped }));
  await resolveRead();
  expect(changes).toEqual([[stripped, 'system']]);
});

test('a delayed extraction cannot replace typing before the debounced manual save', async () => {
  await act(async () => { root = create(page('old')); });
  const editor = root.root.findAllByType(Editor).find(node => node.props.initialMarkdown?.startsWith('old'))!;
  const text = 'Edited\n## Action items\n- Keep me';
  await act(async () => {
    editor.props.onChange({ markdown: text, json: [] });
    finish.get('old')!(true);
  });
  expect(changes).toEqual([[{ markdown: text, summary_json: [] }, 'user']]);
  await act(async () => root.unmount());
  expect(saves).toEqual([{ meetingId: 'm', summary: { markdown: text, summary_json: [] }, userEdit: true }]);
});

test('a new completion accepts matching backfill only; late IPC and older list reads lose', async () => {
  let release!: (rows: unknown[]) => void;
  list = () => new Promise(resolve => { release = resolve; });
  await act(async () => { root = create(page('old')); });
  await act(async () => root.update(page('new')));
  list = async () => [{ id: 'current' }];
  const summary = { markdown: 'new', original_markdown: 'new\n## Action items\n- Send terms' };
  await act(async () => {
    announceChange('actions', { meetingId: 'm', actionVersion: 'new', summary });
    finish.get('new')!(false); // Backfill committed first.
    finish.get('old')!(true);
  });
  await act(async () => release([{ id: 'stale' }]));
  expect(changes).toEqual([[summary, 'system']]);
  expect(reads).toEqual([]);
  expect(root.root.findByType(List).props.items).toEqual([{ id: 'current' }]);
});
