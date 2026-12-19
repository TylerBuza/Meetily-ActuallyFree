import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, spyOn, test } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';

const noop = () => {};
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>;
const Confirm = () => null;
const Item = React.forwardRef(() => null);
const Checkbox = () => null;
const push = mock((_url: string) => {});
const meetings = [{ id: 'active', title: 'Open' }, { id: 'other', title: 'Other' }];
const failed = new Set<string>();
const removed: string[] = [];
const writes: string[] = [];
mock.module('next/navigation', () => ({ useRouter: () => ({ push }), usePathname: () => '/meeting-details' }));
mock.module('sonner', () => ({ toast: { success: noop, error: noop } }));
mock.module('@/lib/analytics', () => ({ default: { trackMeetingDeleted: noop } }));
mock.module('@/components/Sidebar/SidebarProvider', () => ({ useSidebar: () => ({
  currentMeeting: meetings[0], meetings,
}), useSidebarSize: () => ({ sidebarWidth: 250 }) }));
mock.module('@/contexts/ImportDialogContext', () => ({ useImportDialog: () => ({}) }));
mock.module('@/contexts/WorkspaceContext', () => ({ useWorkspace: () => ({ groups: [], people: [], groupById: noop }) }));
mock.module('@/contexts/RecordingStateContext', () => ({ useRecordingState: () => ({}) }));
mock.module('@/contexts/ConfigContext', () => ({ useConfig: () => ({}) }));
mock.module('@/components/recording/RecordingPill', () => ({ useRecordingClock: () => 0 }));
mock.module('@/hooks/useUserName', () => ({ useUserName: noop }));
mock.module('@/hooks/useDiarizationEngine', () => ({ useDiarizationEngine: () => ({}) }));
mock.module('@/components/MeetingDetails/RetranscribeDialog', () => ({ RetranscribeDialog: noop }));
mock.module('@/components/About', () => ({ About: noop }));
mock.module('@/components/meetings/ExportMeetingsDialog', () => ({ ExportMeetingsDialog: noop }));
mock.module('@/components/ui/confirm-dialog', () => ({ ConfirmDialog: Confirm }));
mock.module('@/components/ui/checkbox', () => ({ Checkbox }));
mock.module('@/components/ui/editable-title', () => ({ EditableTitle: noop }));
mock.module('@/components/ui/combobox', () => ({ Combobox: noop }));
mock.module('@/components/ui/select', () => ({
  Select: noop, SelectContent: noop, SelectItem: noop, SelectTrigger: noop, SelectValue: noop,
}));
mock.module('@/components/ui/tooltip', () => ({ Hint: wrap }));
mock.module('@/components/ui/dialog', () => ({
  Dialog: noop, DialogTitle: noop, DialogTrigger: noop, DialogContent: noop, DialogHeader: noop,
  DialogFooter: noop, DialogDescription: noop,
}));
mock.module('@/components/ui/dropdown-menu', () => ({
  DropdownMenu: wrap, DropdownMenuContent: wrap, DropdownMenuItem: Item, DropdownMenuLabel: noop,
  DropdownMenuRadioGroup: noop, DropdownMenuRadioItem: noop, DropdownMenuSeparator: noop,
  DropdownMenuSub: noop, DropdownMenuSubContent: noop, DropdownMenuSubTrigger: noop, DropdownMenuTrigger: noop,
}));
mock.module('@/components/groups/GroupEditor', () => ({ openGroupEditor: noop }));
mock.module('@/components/groups/GroupBits', () => ({
  GroupPicker: noop, GroupDot: noop, GroupChip: noop, createGroupFromPicker: noop, groupOptions: () => [],
}));
const { default: Sidebar } = await import('../../src/components/Sidebar');
const { default: Library } = await import('../../src/app/meetings/page');
const { MeetingHeader } = await import('../../src/components/meeting/MeetingHeader');
const { useMeetingNotes } = await import('../../src/hooks/meeting-details/useMeetingNotes');
let notes: ReturnType<typeof useMeetingNotes>;
function ActiveNotes() {
  notes = useMeetingNotes('active');
  return null;
}
let root: ReactTestRenderer;
const show = (ui: React.ReactElement) => act(async () => root.update(<><ActiveNotes />{ui}</>));
const confirm = async () => {
  const dialog = root.root.findByType(Confirm);
  expect(dialog.props.open).toBe(true);
  await act(async () => { await dialog.props.onConfirm(); });
};
const selectDelete = () => act(async () => {
  root.root.findAllByType(Item).find(node => node.props.variant === 'danger')!.props.onSelect();
});
beforeEach(async () => {
  failed.clear();
  removed.length = writes.length = 0;
  push.mockClear();
  Object.defineProperty(globalThis, 'window', {
    // Hold the debounce until navigation, even on a slow first render of the rail.
    configurable: true, value: Object.assign(new EventTarget(), {
      setTimeout: () => 1, clearTimeout: noop, location: { search: '' },
    }),
  });
  mockIPC(async (command, args: any) => {
    if (command === 'diarization_models_available') return false;
    if (command === 'api_get_meeting_notes') return null;
    if (command === 'api_save_meeting_notes') return writes.push(args.markdown);
    if (command !== 'api_delete_meeting') throw new Error(`Unexpected IPC: ${command}`);
    if (failed.has(args.meetingId)) throw new Error('Synthetic lock');
    removed.push(args.meetingId);
    return { status: 'success' };
  });
  root = create(<></>);
  await show(<></>);
  await act(async () => notes.schedule({ json: [], markdown: Promise.resolve('Still mine') }));
});
afterEach(async () => {
  await act(async () => root.unmount());
  clearMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

test('header stays on a failed deletion and retires notes before navigating on success', async () => {
  await show(<MeetingHeader meetingId="active" title="Open" groupId={null} people={[]}
    onGroupChange={noop} onRename={async () => true} onPersonClick={noop} onExport={noop}
    onCopyTranscript={noop} onCopySummary={noop} hasSummary={false} onOpenFolder={noop} onTranscriptChanged={noop} />);
  failed.add('active');
  await selectDelete();
  const log = spyOn(console, 'error').mockImplementation(noop);
  try { await confirm(); } finally { log.mockRestore(); }
  expect(push).not.toHaveBeenCalled();
  expect(notes.state).toBe('pending');
  failed.clear();
  await confirm();
  expect(removed).toEqual(['active']);
  expect(push).toHaveBeenCalledWith('/');
  await act(async () => root.update(<></>));
  expect(writes).toHaveLength(0);
});

test('sidebar partial deletion does not navigate away from the failed member or discard its edit', async () => {
  await show(<Sidebar />);
  failed.add('active');
  for (const row of root.root.findAllByType(Checkbox)) {
    await act(async () => row.props.onClick({ stopPropagation: noop, shiftKey: false }));
  }
  await act(async () => root.root.findByProps({ 'aria-label': 'Delete selected meetings' }).props.onClick());
  const log = spyOn(console, 'error').mockImplementation(noop);
  try { await confirm(); } finally { log.mockRestore(); }
  expect(removed).toEqual(['other']);
  expect(push).not.toHaveBeenCalled();
  await act(async () => root.update(<></>));
  expect(writes).toEqual(['Still mine']);
});

test('library row deletion cancels an outstanding note before the editor unmounts', async () => {
  await show(<Library />);
  expect(root.root.findAllByType(Item)).toHaveLength(0);
  const actions = root.root.findByProps({ 'aria-label': 'Actions for Open' });
  expect(actions.props['aria-haspopup']).toBe('menu');
  await act(async () => actions.props.onClick({ stopPropagation: noop, detail: 1 }));
  expect(root.root.findAllByType(Item).filter(item => item.props.variant === 'danger')).toHaveLength(1);
  await selectDelete();
  await confirm();
  await act(async () => root.update(<></>));
  expect(removed).toEqual(['active']);
  expect(writes).toHaveLength(0);
});
