import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';

const events = new Map<string, (event: { payload: any }) => Promise<void> | void>();
const calls: string[] = [];
const push = mock((_url: string) => {});
const refresh = mock(() => {});
const error = mock((_message: string) => {});
let recording = false;
let saveClaimed = false;
Object.assign(globalThis, { React });
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (name: string) => {
    calls.push(name);
    if (name === 'validate_audio_file_command') {
      return { path: 'fixture.wav', filename: 'fixture', duration_seconds: 10, size_bytes: 800, format: 'wav' };
    }
    if (name === 'cancel_import_command' && saveClaimed) throw new Error('Already saving');
  },
}));
mock.module('@tauri-apps/api/event', () => ({
  listen: async (name: string, handler: any) => {
    events.set(name, handler);
    return () => events.delete(name);
  },
}));
mock.module('@/lib/analytics', () => ({ default: { track: async () => {}, trackError: async () => {} } }));
mock.module('@/lib/summary-language-preferences', () => ({ applyPinnedSummaryLanguageToMeeting: async () => {} }));
mock.module('sonner', () => ({ toast: { success() {}, info() {}, error } }));
mock.module('next/navigation', () => ({ useRouter: () => ({ push }) }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({ refetchMeetings: refresh }) }));
mock.module('@/contexts/PostCallJobsContext', () => ({ usePostCallJobs: () => ({ snapshot: { recording } }) }));
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => ({ selectedLanguage: 'auto' }) }));
mock.module('@/hooks/useTranscriptionModels', () => ({
  useTranscriptionModels: () => ({
    availableModels: [], selectedModelKey: null, loadingModels: false, fetchModels() {}, resetSelection() {},
  }),
}));
const wrap = ({ children }: any) => <>{children}</>;
mock.module('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: any) => open ? children : null,
  DialogTitle: wrap, DialogContent: wrap, DialogDescription: wrap, DialogFooter: wrap, DialogHeader: wrap,
}));
mock.module('@/components/ui/button', () => ({ Button: (props: any) => <button {...props} /> }));
mock.module('@/components/ui/input', () => ({ Input: (props: any) => <input {...props} /> }));
mock.module('@/components/ui/select', () => ({
  Select: wrap, SelectValue: wrap, SelectItem: wrap, SelectContent: wrap, SelectTrigger: wrap,
}));
const { ImportAudioDialog } = await import('../../src/components/ImportAudio/ImportAudioDialog');
function Host() {
  const [open, setOpen] = React.useState(true);
  return <>
    <button onClick={() => setOpen(true)}>Open import</button>
    <ImportAudioDialog open={open} onOpenChange={setOpen} preselectedFile="fixture.wav" />
  </>;
}
let root: ReactTestRenderer;
const button = (text: string) => root.root.findAllByType('button').find(node => node.children.includes(text))!;
const click = (label: string) => act(async () => { await button(label).props.onClick(); });
const send = (name: string, payload: any) => act(async () => { await events.get(name)!({ payload }); });
const complete = () => send('import-complete', { meeting_id: 'imported', segments_count: 2, duration_seconds: 10 });
beforeEach(async () => {
  calls.length = 0;
  recording = false;
  saveClaimed = false;
  push.mockClear();
  refresh.mockClear();
  error.mockClear();
  await act(async () => { root = create(<Host />); });
  await click('Import');
  await send('import-progress', { stage: 'transcribing', progress_percentage: 45, message: 'Transcribing…' });
});
afterEach(async () => { await act(async () => root.unmount()); });

test('hiding a waiting import frees the recorder; reopening keeps ownership and progress', async () => {
  await click('Run in background');
  recording = true;
  await click('Open import');
  expect(JSON.stringify(root.toJSON())).toContain('Import resumes after Stop');
  expect(JSON.stringify(root.toJSON())).toContain('45');
  expect(calls).toEqual(['validate_audio_file_command', 'start_import_audio_command']);
  recording = false;
  await complete();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(push).not.toHaveBeenCalled();
});

test('native save can reject cancellation; keep listening for that completion', async () => {
  saveClaimed = true;
  await click('Cancel import');
  expect(error).toHaveBeenCalledTimes(1);
  expect(button('Run in background')).toBeDefined();
  await send('import-progress', { stage: 'saving', progress_percentage: 90, message: 'Saving…' });
  expect(button('Cancel import').props.disabled).toBe(true);
  await complete();
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(push).toHaveBeenCalledWith('/meeting-details?id=imported');
});

test('only acknowledged cancellation dismisses and ignores late import events', async () => {
  await click('Cancel import');
  expect(calls.at(-1)).toBe('cancel_import_command');
  expect(button('Run in background')).toBeUndefined();
  await complete();
  expect(refresh).not.toHaveBeenCalled();
  expect(push).not.toHaveBeenCalled();
});
