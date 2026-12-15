import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, expect, mock, test } from 'bun:test';
const calls: Array<[string, any]> = [];
mock.module('@tauri-apps/api/core', () => ({invoke: async (command: string, args: any) => {
  calls.push([command, args]); return {speaker: args.to, count: 1, removedName: false};
}}));
mock.module('@/contexts/WorkspaceContext', () => ({useWorkspace: () => ({people: [{id:'host', displayName:'Host', meetingCount:1}]})}));
mock.module('@/hooks/useUserName', () => ({useUserName: () => 'Andrew'}));
mock.module('@/lib/workspace-api', () => ({announceChange: () => {}}));
mock.module('sonner', () => ({toast: {success: () => {}, error: () => {}}}));
const wrap = ({children}: any) => <div>{children}</div>;
mock.module('@/components/ui/dialog', () => ({Dialog:wrap, DialogContent:wrap, DialogDescription:wrap, DialogTitle:wrap}));
mock.module('@/components/ui/command', () => ({Command:wrap, CommandEmpty:wrap, CommandGroup:wrap, CommandInput:wrap, CommandList:wrap, CommandItem: (props:any) => <button data-choice={props.value} onClick={props.onSelect}>{props.children}</button>}));
mock.module('@/components/ui/avatar', () => ({Avatar:wrap}));
mock.module('@/components/ui/button', () => ({Button: (props:any) => <button {...props}/> }));
const { SpeakerIdentityDialog } = await import('../../src/components/people/SpeakerIdentityDialog');
let root: ReactTestRenderer;
afterEach(async () => {await act(async () => root?.unmount()); calls.length=0;});
async function render() {
  await act(async () => {root=create(<SpeakerIdentityDialog open onOpenChange={() => {}} speaker="You + Speaker 3 + Speaker 6" transcriptId="turn" meetingId="meeting"/>);});
  await act(async () => root.root.findByType('select').props.onChange({target:{value:'Speaker 3'}}));
}
async function chooseHost() {
  await act(async () => root.root.findAllByType('button').find(button => button.props['data-choice']==='Host host')!.props.onClick());
}
test('meeting rename from an overlap sends only the selected speaker', async () => {
  await render(); await chooseHost();
  expect(calls).toEqual([['rename_meeting_speaker', {meetingId:'meeting', from:'Speaker 3', to:'Host'}]]);
});
test('per-line edit sends the selected component and transcript identity', async () => {
  await render();
  await act(async () => root.root.findAllByType('button').find(button => button.children.includes('Just this line'))!.props.onClick());
  await chooseHost();
  expect(calls).toEqual([['reassign_transcript_speaker', {meetingId:'meeting', transcriptId:'turn', from:'Speaker 3', to:'Host'}]]);
});
for (const [preferred, saved] of [['Alice', 'alice'], ['You', 'Jay (You)']]) {
  test(`review of ${preferred} selects the exact ${saved} component instead of Bob`, async () => {
    await act(async () => {
      root = create(<SpeakerIdentityDialog open onOpenChange={() => {}} speaker={`Bob + ${saved}`}
        preferredComponent={preferred} transcriptId="turn" meetingId="meeting" />);
    });
    expect(root.root.findByType('select').props.value).toBe(saved);
    await act(async () => root.root.findAllByType('button').find(button => button.children.includes('Just this line'))!.props.onClick());
    await chooseHost();
    expect(calls).toEqual([['reassign_transcript_speaker', { meetingId: 'meeting', transcriptId: 'turn', from: saved, to: 'Host' }]]);
  });
}
test('grouped bulk edits require one explicit exact spelling, with its own count', async () => {
  await act(async () => {
    root = create(<SpeakerIdentityDialog open onOpenChange={() => {}} speaker="Alice" meetingId="meeting"
      labelCounts={[{ label: 'Alice', count: 3 }, { label: 'Bob + alice', count: 4 }, { label: 'alice', count: 1 }]} />);
  });
  expect(root.root.findByType('select').props.value).toBe('');
  expect(root.root.findAllByProps({ 'data-choice': 'Host host' })).toHaveLength(0);
  await act(async () => root.root.findByType('select').props.onChange({ target: { value: 'alice' } }));
  expect(root.root.findAllByType('p').map(p => p.children.join(''))).toContain('Exact label “alice” · 5 lines in this meeting');
  await chooseHost();
  expect(calls).toEqual([['rename_meeting_speaker', { meetingId: 'meeting', from: 'alice', to: 'Host' }]]);
});
test('two local aliases on a shared row never default to the first speaker or an automatic alias', async () => {
  await act(async () => {
    root = create(<SpeakerIdentityDialog open onOpenChange={() => {}} speaker="Bob + You + Jay (You)"
      preferredComponent="You" transcriptId="turn" meetingId="meeting" />);
  });
  expect(root.root.findByType('select').props.value).toBe('');
  expect(root.root.findAllByProps({ 'data-choice': 'Host host' })).toHaveLength(0);
  expect(root.root.findAllByType('option').map(option => option.children[0])).toContain('Jay (You)');
});
test('reviewing a shared line starts on the chosen voice and reports the edit scope', async () => {
  const onRenamed = mock(() => {});
  await act(async () => {
    root = create(<SpeakerIdentityDialog open onOpenChange={() => {}} speaker="You + Speaker 3"
      preferredComponent="Speaker 3" transcriptId="turn" meetingId="meeting" onRenamed={onRenamed} />);
  });
  expect(root.root.findByType('select').props.value).toBe('Speaker 3');
  await act(async () => root.root.findAllByType('button').find(button => button.children.includes('Just this line'))!.props.onClick());
  await chooseHost();
  expect(onRenamed).toHaveBeenCalledWith({ scope: 'line', from: 'Speaker 3', to: 'Host', count: 1, removedName: false });
});
