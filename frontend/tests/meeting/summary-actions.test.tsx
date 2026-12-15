import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { MeetingDocumentProps } from '../../src/components/meeting/MeetingDocument';

// Hold the acknowledgements, not the React effects. SQLite may have already
// committed when the user types, changes views, or sees the next completion.
const finish = new Map<string, (accepted: boolean) => void>();
const changes: Array<[unknown, string]> = [];
const saves: unknown[] = [];
let list: () => Promise<unknown[]>;
mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: any) => {
  if (command === 'api_list_action_items') return list();
  if (command === 'api_get_meeting_notes') return null;
  if (command === 'api_sync_ai_action_items') {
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
const page = (version: string) => {
  const data = { markdown: `${version}\n## Action items\n- Send terms` };
  const props: MeetingDocumentProps = {
    meetingId: 'm', aiSummary: data, summaryStatus: 'completed', summaryUserEdited: false,
    actionSource: { meeting_id: 'm', status: 'completed', process_id: version, actionVersion: version, data, userEdited: false },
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
  changes.length = saves.length = 0;
  finish.clear();
  list = async () => [];
});
afterEach(async () => {
  await act(async () => root?.unmount());
  Reflect.deleteProperty(globalThis, 'window');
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
  expect(root.root.findByType(List).props.items).toEqual([{ id: 'current' }]);
});
