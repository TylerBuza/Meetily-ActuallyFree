import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { TranscriptUpdate } from '@/types';
import type { MeetingMetadata } from '@/services/indexedDBService';

let isRecording = false;
let recordingId = 'live';
let receive: (update: TranscriptUpdate) => void;
let start: (payload: { recording_id?: string; meeting_name: string; folder_path: string }) => void;
let stop: (payload: { recording_id: string; folder_path: string }) => void;
let startRegistrations = 0;
let history: Promise<unknown[]>;
let folder: Promise<string>;
const attached: string[][] = [];
const completed: string[] = [];
const discarded: string[] = [];
const requested: string[] = [];
const warnings: string[] = [];
const saved: TranscriptUpdate[] = [];
const reconciled: Array<[string, TranscriptUpdate[]]> = [];
const journalKeys: string[] = [];
const metadata: MeetingMetadata[] = [];

mock.module('@/contexts/RecordingStateContext', () => ({
  useRecordingState: () => ({ isRecording, recordingId: isRecording ? recordingId : null }),
}));
mock.module('@/services/recordingService', () => ({
  recordingService: {
    onRecordingStarted: async (handler: typeof start) => {
      start = handler;
      startRegistrations++;
      return () => {};
    },
    onRecordingStopped: async (handler: typeof stop) => { stop = handler; return () => {}; },
    getRecordingMeetingName: async () => 'Example',
    getMeetingFolderPath: () => folder,
  },
}));
mock.module('@/services/indexedDBService', () => ({
  indexedDBService: {
    init: async () => {},
    saveMeetingMetadata: async (row: MeetingMetadata) => { metadata.push(row); },
    attachRecordingFolder: async (id: string, path: string) => { attached.push([id, path]); },
    markMeetingSaved: async (id: string) => { completed.push(id); },
    deleteMeeting: async (id: string) => { discarded.push(id); },
    saveTranscript: async (id: string, update: TranscriptUpdate) => { saved.push(update); journalKeys.push(id); },
    saveMissingHistory: async (id: string, updates: TranscriptUpdate[]) => { reconciled.push([id, updates]); },
  },
}));
mock.module('@/services/transcriptService', () => ({
  transcriptService: {
    onTranscriptUpdate: async (handler: typeof receive) => { receive = handler; return () => {}; },
    getTranscriptHistory: (id: string) => { requested.push(id); return history; },
  },
}));
mock.module('sonner', () => ({ toast: { success: () => {}, error: (message: string) => { warnings.push(message); } } }));

const { TranscriptProvider, useTranscripts } = await import('../../src/contexts/TranscriptContext');
let context: ReturnType<typeof useTranscripts>;
let root: ReactTestRenderer;
function Consumer() {
  context = useTranscripts();
  return null;
}
const mount = () => { root = create(<TranscriptProvider><Consumer /></TranscriptProvider>); };
const turn = (sequence_id: number, source: string, capture_source?: 'mic' | 'system'): TranscriptUpdate => ({
  source, sequence_id, capture_source, text: 'Yes.', timestamp: '12:00:01',
  is_partial: false, confidence: 0.9, chunk_start_time: 1.125, audio_start_time: 1.125, audio_end_time: 2, duration: 0.875,
});

beforeEach(async () => {
  const values = new Map<string, string>();
  globalThis.localStorage = globalThis.sessionStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
    clear: () => values.clear(), key: () => null, get length() { return values.size; },
  };
  sessionStorage.setItem('indexeddb_current_meeting_id', 'live');
  saved.length = 0;
  reconciled.length = 0;
  journalKeys.length = 0;
  metadata.length = 0;
  attached.length = completed.length = 0;
  requested.length = discarded.length = warnings.length = 0;
  startRegistrations = 0;
  isRecording = false;
  recordingId = 'live';
  folder = Promise.resolve('live-folder');
  history = Promise.resolve([]);
  await act(async () => { mount(); });
});
afterEach(async () => { await act(async () => { root.unmount(); }); });

test('Start, both first turns, an edit and the stop snapshot can share one render', async () => {
  await act(async () => {
    start({ meeting_name: 'This take', folder_path: 'this-folder' });
    receive(turn(1, 'Guest', 'system'));
    receive(turn(0, 'You', 'mic'));
    context.flushBuffer();
    const [local, remote] = context.transcriptsRef.current;
    expect(local.capture_source).toBe('mic');
    context.reassignSegment(remote.id, 'Speaker 7');
    receive(turn(1, 'Guest', 'system'));
    context.flushBuffer();
    expect(context.transcriptsRef.current[1]).toMatchObject({
      speaker: 'Speaker 7', speaker_edited: true, capture_source: 'system',
    });
  });
  expect(startRegistrations).toBe(1);
  expect(metadata).toHaveLength(1);
  expect(metadata[0]).toMatchObject({
    meetingId: context.currentMeetingId, title: 'This take', folderPath: 'this-folder',
  });
  expect(journalKeys).toEqual([metadata[0].meetingId, metadata[0].meetingId]);
  expect(context.transcripts).toEqual(context.transcriptsRef.current);
});

test('a missed Start binds native history to this take, ignoring a stale journal and duplicate acknowledgements', async () => {
  await act(async () => {
    receive(turn(0, 'Guest', 'system'));
    context.flushBuffer();
    context.reassignSegment('seg_0', 'Name from a different meeting');
  });
  const first = { ...turn(0, 'Guest', 'system'), recording_id: 'next' };
  const { source, timestamp, ...rest } = first;
  history = Promise.resolve([{ ...rest, id: 'seg_0', display_time: timestamp, speaker: source }]);
  isRecording = true;
  recordingId = 'next';
  await act(async () => {
    receive(first);
    root.update(<TranscriptProvider><Consumer /></TranscriptProvider>);
  });
  expect(journalKeys).toEqual(['live']);
  expect(metadata).toHaveLength(1);
  expect(metadata[0]).toMatchObject({ meetingId: 'next', folderPath: 'live-folder' });
  expect(reconciled[0][0]).toBe('next');
  expect(context.transcriptsRef.current).toHaveLength(1);
  expect(context.transcriptsRef.current[0]).toMatchObject({
    speaker: 'Guest', speaker_edited: false, capture_source: 'system', sequence_id: 0,
  });
  await act(async () => {
    context.reassignSegment('seg_0', 'Dana');
    start({ recording_id: 'next', meeting_name: 'Example', folder_path: 'live-folder' });
    receive({ ...turn(1, 'You', 'mic'), recording_id: 'live' });
    receive({ ...turn(1, 'You', 'mic'), recording_id: 'next' });
    context.flushBuffer();
    stop({ recording_id: 'live', folder_path: 'previous' });
    stop({ recording_id: 'next', folder_path: 'live-folder' });
    await context.markMeetingAsSaved();
  });
  expect(attached).toEqual([['next', 'live-folder']]);
  expect(completed).toEqual(['next']);
  expect(journalKeys).toEqual(['live', 'next']);
  expect(metadata).toHaveLength(1);
  expect(context.transcriptsRef.current.map(t => [t.speaker, t.capture_source])).toEqual([
    ['Dana', 'system'], ['You', 'mic'],
  ]);
  expect(sessionStorage.getItem('indexeddb_current_meeting_id')).toBeNull();
});

test('a delayed mount lookup cannot attach the previous folder or clear a later take', async () => {
  let finish!: (path: string) => void;
  folder = new Promise(resolve => { finish = resolve; });
  isRecording = true;
  await act(async () => {
    root.update(<TranscriptProvider><Consumer /></TranscriptProvider>);
  });
  await act(async () => {
    start({ recording_id: 'next', meeting_name: 'New meeting', folder_path: 'new-folder' });
    receive({ ...turn(0, 'You', 'mic'), recording_id: 'next' });
    finish('old-folder');
    context.flushBuffer();
  });
  expect(metadata).toHaveLength(1);
  expect(metadata[0]).toMatchObject({ meetingId: 'next', folderPath: 'new-folder' });
  expect(reconciled).toEqual([]);
  expect(context.transcriptsRef.current[0].capture_source).toBe('mic');
});

test('a reload during Stop recovers both tracks and the edit even if the WebView missed every event', async () => {
  await act(async () => {
    receive(turn(0, 'You', 'mic'));
    context.flushBuffer();
    context.reassignSegment('seg_0', 'Alicia');
    root.unmount();
  });
  await act(async () => { mount(); });
  const completion = {
    call_api: true, recording_id: 'live', transcript_count: 2, folder_path: 'one', meeting_name: 'Example',
  };
  history = Promise.resolve([turn(0, 'You', 'mic'), turn(1, 'Dana', 'system')].map(({ source, timestamp, ...rest }) => ({
    ...rest, id: `seg_${rest.sequence_id}`, speaker: source, display_time: timestamp,
    matched_person_id: rest.sequence_id === 1 ? 'p1' : undefined,
  })));
  await act(async () => {
    await context.reconcileStoppedRecording(completion);
    receive({ ...turn(1, 'Guest', 'system'), recording_id: 'live' });
    await context.reconcileStoppedRecording(completion);
    context.flushBuffer();
    await context.markMeetingAsSaved();
  });
  expect(requested).toEqual(['live']);
  expect(context.transcriptsRef.current.map(t => [t.sequence_id, t.speaker, t.capture_source, t.speaker_edited, t.matched_person_id])).toEqual([
    [0, 'Alicia', 'mic', true, undefined], [1, 'Dana', 'system', false, 'p1'],
  ]);
  expect(warnings).toEqual([]);
  expect(reconciled[0][1][0].source).toEqual('You');
  expect(completed).toEqual(['live']);
  expect(localStorage.getItem('meetily-speaker-edits:live')).toBeNull();
});

test('a stalled final lookup cannot block Stop or deliver rows after the snapshot', async () => {
  let finish!: (rows: unknown[]) => void;
  history = new Promise(resolve => { finish = resolve; });
  const timeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void, ms: number) => {
    if (ms === 4000) return queueMicrotask(fn);
    return timeout(fn, ms);
  }) as unknown as typeof setTimeout;
  try {
    await act(async () => {
      start({ recording_id: 'live', folder_path: 'folder', meeting_name: 'Example' });
      receive(turn(0, 'Guest', 'system'));
      await context.reconcileStoppedRecording({ call_api: true, recording_id: 'live', transcript_count: 2 });
      finish([{ ...turn(1, 'You', 'mic'), speaker: 'You', display_time: '12:00:02', id: 'seg_1' }]);
    });
  } finally {
    globalThis.setTimeout = timeout;
  }
  expect(requested).toEqual(['live']);
  expect(context.transcriptsRef.current.map(t => t.sequence_id)).toEqual([0]);
  expect(warnings).toHaveLength(1);
  expect(reconciled).toHaveLength(0);
});

test('short discard retires only its own recovery key, even before a retry in the same render', async () => {
  await act(async () => {
    start({ recording_id: 'live', meeting_name: 'Short', folder_path: 'first' });
    receive({ ...turn(0, 'You', 'mic'), recording_id: 'live' });
    context.flushBuffer();
    context.reassignSegment('seg_0', 'Alicia');
    context.clearTranscripts();
    context.discardRecording('live');
    expect(context.canCompleteRecording('live')).toBe(false);
    start({ recording_id: 'next', meeting_name: 'Retry', folder_path: 'second' });
    start({ recording_id: 'live', meeting_name: 'Replay', folder_path: 'first' });
    receive({ ...turn(0, 'You', 'mic'), recording_id: 'live' });
    receive({ ...turn(0, 'Guest', 'system'), recording_id: 'next' });
    context.flushBuffer();
  });
  expect(discarded).toEqual(['live']);
  expect(completed).toEqual([]);
  expect(localStorage.getItem('meetily-speaker-edits:live')).toBeNull();
  expect(sessionStorage.getItem('indexeddb_current_meeting_id')).toBe('next');
  expect(context.transcriptsRef.current.map(t => [t.speaker, t.capture_source])).toEqual([['Guest', 'system']]);
  expect(warnings).toEqual([]);
});

test('a delayed save reply cannot retire the next take or clear its words and edits', async () => {
  await act(async () => {
    start({ recording_id: 'live', meeting_name: 'One', folder_path: 'first' });
    expect(context.canCompleteRecording('live')).toBe(true);
    start({ recording_id: 'next', meeting_name: 'Two', folder_path: 'second' });
    expect(context.canCompleteRecording('live')).toBe(false);
    receive({ ...turn(0, 'Guest', 'system'), recording_id: 'next' });
    context.flushBuffer();
    context.reassignSegment('seg_0', 'Dana');
    await context.markMeetingAsSaved('live');
    context.clearTranscripts('live');
  });
  expect(context.canCompleteRecording('next')).toBe(true);
  expect(context.currentMeetingId).toBe('next');
  expect(localStorage.getItem('meetily-speaker-edits:next')).toContain('Dana');
  expect(completed).toEqual(['live']);
  expect(context.transcriptsRef.current.map(t => [t.speaker, t.capture_source])).toEqual([['Dana', 'system']]);
});

test('event, buffered merge, future label and native history keep their original tracks and edits', async () => {
  await act(async () => {
    receive(turn(5, 'You', 'mic'));
    receive(turn(6, 'Speaker 1', 'system'));
    receive(turn(7, 'Speaker 2', 'system'));
    context.mergeSpeakers('Speaker 1', 'Speaker 2');
    context.flushBuffer();
  });
  const original = context.transcriptsRef.current;
  expect(original.map(t => t.speaker_edited)).toEqual([false, true, false]);
  await act(async () => {
    context.renameSpeaker('You', 'Local alias');
    context.reassignSegment(original[2].id, 'You');
    receive(turn(8, 'Speaker 1', 'system'));
    receive(turn(9, 'Guest'));
    context.flushBuffer();
  });
  const verify = () => {
    const lines = context.transcriptsRef.current;
    expect(lines.map(t => [t.sequence_id, t.speaker, t.capture_source, t.speaker_edited])).toEqual([
      [5, 'Local alias', 'mic', true],
      [6, 'Speaker 2', 'system', true],
      [7, 'You', 'system', true],
      [8, 'Speaker 2', 'system', true],
      [9, 'Guest', undefined, false],
    ]);
    for (const line of lines) {
      expect(line).toMatchObject({ text: 'Yes.', audio_start_time: 1.125, audio_end_time: 2, duration: 0.875 });
    }
  };
  verify();
  expect(saved.map(t => t.source)).toEqual(['You', 'Speaker 1', 'Speaker 2', 'Speaker 1', 'Guest']);
  await act(async () => { root.unmount(); });
  isRecording = true;
  history = Promise.resolve(saved.map(({ source, timestamp, ...rest }) => ({
    ...rest, speaker: source, display_time: timestamp, id: `seg_${rest.sequence_id}`,
  })));
  await act(async () => { mount(); });
  verify();
  expect(reconciled).toEqual([['live', saved]]);
});

test('a history-only event joins recovery under its original ID and keeps the raw acoustic match', async () => {
  await act(async () => { root.unmount(); });
  isRecording = true;
  const raw = { ...turn(0, 'Dana', 'system'), matched_person_id: 'p1' };
  const { source, timestamp, ...rest } = raw;
  history = Promise.resolve([{ ...rest, id: 'native-0', display_time: timestamp, speaker: source }]);
  await act(async () => { mount(); });
  await act(async () => {
    context.reassignSegment('native-0', 'Alex');
    receive(raw);
    context.flushBuffer();
  });
  expect(context.transcriptsRef.current).toHaveLength(1);
  expect(context.transcriptsRef.current[0]).toMatchObject({
    id: 'native-0', sequence_id: 0, speaker: 'Alex', speaker_edited: true, capture_source: 'system',
  });
  expect(reconciled).toEqual([['live', [raw]]]);
  expect(reconciled[0][1][0]).not.toHaveProperty('id');
  expect(saved).toHaveLength(0);
});

test('simultaneous identical words are distinct events even during a history reload', async () => {
  await act(async () => { root.unmount(); });
  isRecording = true;
  let finish!: (rows: unknown[]) => void;
  history = new Promise(resolve => { finish = resolve; });
  await act(async () => { mount(); });
  await act(async () => {
    context.addTranscript(turn(4, 'You', 'mic'));
    context.addTranscript(turn(5, 'Guest', 'system'));
  });
  await act(async () => {
    finish([{
      id: 'seg_4', sequence_id: 4, text: 'Yes.', speaker: 'You', display_time: '12:00:01',
      audio_start_time: 1.125, audio_end_time: 2, capture_source: 'mic',
    }]);
  });
  expect(context.transcriptsRef.current.map(t => [t.sequence_id, t.capture_source])).toEqual([[4, 'mic'], [5, 'system']]);
});

test('a live profile ID follows its matching event and is discarded by a user override', async () => {
  await act(async () => {
    receive({ ...turn(0, 'Casey', 'system'), matched_person_id: 'p1' });
    receive({ ...turn(1, 'Casey', 'mic'), matched_person_id: 'p1' });
    receive({ ...turn(2, 'Dana', 'system'), matched_person_id: 'p2' });
    context.flushBuffer();
  });
  expect(context.transcriptsRef.current.map(t => t.matched_person_id)).toEqual(['p1', undefined, 'p2']);
  await act(async () => {
    context.reassignSegment(context.transcriptsRef.current[0].id, 'Sam');
    context.renameSpeaker('Dana', 'Dee');
    receive({ ...turn(3, 'Dana', 'system'), matched_person_id: 'p2' });
    context.flushBuffer();
  });
  expect(context.transcriptsRef.current.map(t => [t.speaker, t.capture_source, t.matched_person_id])).toEqual([
    ['Sam', 'system', undefined], ['Casey', 'mic', undefined], ['Dee', 'system', undefined], ['Dee', 'system', undefined],
  ]);
  expect(saved[0].matched_person_id).toBe('p1');
});

test('an absent label does not invent a channel or undo a cleared first turn', async () => {
  await act(async () => {
    receive(turn(1, '', 'system'));
    receive(turn(0, '', 'mic'));
    receive(turn(2, ''));
    context.flushBuffer();
  });
  const first = context.transcriptsRef.current[0];
  expect(context.transcriptsRef.current.map(t => [t.sequence_id, t.speaker])).toEqual([
    [0, 'You'], [1, 'Guest'], [2, undefined],
  ]);
  await act(async () => { context.reassignSegment(first.id, ''); });
  expect(context.transcriptsRef.current[0]).toMatchObject({
    speaker: undefined, speaker_edited: true, capture_source: 'mic',
  });
  expect(context.detectedSpeakers.map(s => s.name)).toEqual(['Guest']);
  await act(async () => { root.unmount(); });
  isRecording = true;
  history = Promise.resolve([{
    id: 'seg_0', sequence_id: 0, text: 'Yes.', display_time: '12:00:01',
    audio_start_time: 1.125, audio_end_time: 2, capture_source: 'mic',
  }]);
  await act(async () => { mount(); });
  expect(context.transcriptsRef.current[0]).toMatchObject({
    speaker: undefined, speaker_edited: true, capture_source: 'mic',
  });
  expect(context.detectedSpeakers).toEqual([]);
});

test('late history and unflushed rows from a previous recording cannot join the next one', async () => {
  await act(async () => { root.unmount(); });
  isRecording = true;
  let finish!: (rows: unknown[]) => void;
  history = new Promise(resolve => { finish = resolve; });
  await act(async () => { mount(); });
  await act(async () => {
    receive(turn(5, 'Guest', 'system'));
    context.clearTranscripts();
    sessionStorage.setItem('indexeddb_current_meeting_id', 'next');
    receive(turn(6, 'You', 'mic'));
    context.flushBuffer();
    finish([{
      id: 'seg_4', sequence_id: 4, text: 'Earlier recording', speaker: 'You',
      display_time: '12:00:01', audio_start_time: 1.125, audio_end_time: 2, capture_source: 'mic',
    }]);
  });
  expect(context.transcriptsRef.current.map(t => t.sequence_id)).toEqual([6]);
  expect(reconciled).toEqual([]);
});
