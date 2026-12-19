import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { MeetingMetadata } from '@/services/indexedDBService';
import type { StorageService } from '@/services/storageService';
import { persistSpeakerRename, persistTurnSpeaker } from '@/lib/live-speaker-edits';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

const row = (): MeetingMetadata => ({
  meetingId: 'take', title: 'Test', startTime: 1000, lastUpdated: Date.now() - 60_000,
  transcriptCount: 1, savedToSQLite: false, folderPath: 'own-folder',
});
let metadata: MeetingMetadata;
let canRecoverTranscripts: boolean;
let rows: unknown[];
let recording: boolean;
let epoch: number | null;
let activeReadFails: boolean;
let scan: ReturnType<typeof gate> | undefined;
let audio: ReturnType<typeof gate> | undefined;
let database: ReturnType<typeof gate> | undefined;
let cleanup: ReturnType<typeof gate> | undefined;
let failDatabase: boolean;
let failRecovery: boolean;
let recovery: { status: string; cleanup_token?: string };
const cleaned: unknown[] = [];
const attempts: unknown[] = [];
type SaveArgs = Parameters<StorageService['saveMeeting']>;
const saves: SaveArgs[] = [];
const commands: string[] = [];
const marked: string[] = [];
const deleted: string[] = [];
mock.module('@/contexts/RecordingStateContext', () => ({
  useRecordingState: () => ({ canRecoverTranscripts, canStart: false }),
}));
mock.module('@tauri-apps/api/core', () => ({
  invoke: async (name: string, args: unknown) => {
    commands.push(name);
    switch (name) {
      case 'get_recording_state':
        if (activeReadFails) throw new Error('state unavailable');
        return { is_recording: recording, is_paused: false, is_active: recording, recovery_epoch: epoch };
      case 'has_audio_checkpoints': await scan?.wait; return true;
      case 'get_meeting_folder_path': return 'current-live-folder';
      case 'recover_audio_from_checkpoints':
        attempts.push(args);
        await audio?.wait;
        if (failRecovery) throw 'Recording state changed';
        return recovery;
      case 'cleanup_checkpoints': cleaned.push(args); await cleanup?.wait; return;
      default: throw new Error(name);
    }
  },
}));
mock.module('@/services/indexedDBService', () => ({
  indexedDBService: {
    deleteOldMeetings: async () => 0,
    deleteSavedMeetings: async () => 0,
    getAllMeetings: async () => [{ ...metadata }],
    getMeetingMetadata: async () => ({ ...metadata }),
    getTranscripts: async () => rows,
    markMeetingSaved: async (id: string) => { marked.push(id); },
    deleteMeeting: async (id: string) => { deleted.push(id); },
  },
}));
mock.module('@/services/storageService', () => ({
  storageService: { saveMeeting: async (...args: SaveArgs) => {
    saves.push(args);
    await database?.wait;
    if (failDatabase) throw new Error('write failed');
    return { meeting_id: 'stored' };
  } },
}));
mock.module('@/lib/summary-language-preferences', () => ({ applyPinnedSummaryLanguageToMeeting: async () => {} }));
mock.module('@/lib/workspace-api', () => ({ announceChange: () => {} }));
mock.module('sonner', () => ({ toast: { warning: () => {} } }));

const { useTranscriptRecovery } = await import('../../src/hooks/useTranscriptRecovery');
let api: ReturnType<typeof useTranscriptRecovery>;
let root: ReactTestRenderer;
function Recorder() {
  api = useTranscriptRecovery();
  return null;
}
beforeEach(async () => {
  const values = new Map<string, string>();
  globalThis.localStorage = {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => { values.set(key, value); },
    removeItem: key => { values.delete(key); },
    clear: () => values.clear(), key: () => null, get length() { return values.size; },
  };
  rows = [{ sequenceId: 0, text: 'synthetic', source: 'You', audio_start_time: 1.2, audio_end_time: 2.4 }];
  metadata = row();
  canRecoverTranscripts = true;
  epoch = 4;
  recording = activeReadFails = failRecovery = failDatabase = false;
  scan = audio = database = cleanup = undefined;
  attempts.length = cleaned.length = saves.length = commands.length = marked.length = deleted.length = 0;
  recovery = { status: 'success', cleanup_token: 'verified' };
  await act(async () => { root = create(<Recorder />); });
});
afterEach(async () => { await act(async () => { root.unmount(); }); });
async function search() {
  await act(async () => { await api.checkForRecoverableTranscripts(); });
}
async function confirm() {
  await act(async () => { await api.recoverMeeting('take'); });
}

for (const status of ['failed', 'partial', 'none', 'success']) {
  test(`audio ${status}: keep the transcript and only clean a full recovery`, async () => {
    await search();
    recovery.status = status;
    await confirm();
    expect(attempts).toEqual([{ meetingFolder: 'own-folder', recoveryEpoch: 4 }]);
    expect(saves.length).toBe(1);
    expect(saves[0][1]).toMatchObject([{ text: 'synthetic', speaker: 'You', audio_start_time: 1.2, audio_end_time: 2.4 }]);
    expect(marked).toEqual(['take']);
    expect(cleaned).toEqual(status === 'success' ? [{ meetingFolder: 'own-folder', cleanupToken: 'verified' }] : []);
  });
}

test('recovery retains native tracks and replays edits by event ID, never by display label or position', async () => {
  rows = [
    { sequence_id: 27, source: 'You', capture_source: 'mic', text: 'Yes.', audio_start_time: 1.125, audio_end_time: 2 },
    { sequence_id: 31, source: 'Guest', capture_source: 'system', matched_person_id: 'stale', text: 'Yes.', audio_start_time: 1.125, audio_end_time: 2 },
    { sequenceId: 42, source: 'Speaker 2', text: 'Legacy' },
    { source: 'Guest', text: 'No ID' },
    { sequence_id: 45, source: 'Dana', capture_source: 'system', matched_person_id: 'p1', text: 'Bye.' },
  ];
  persistSpeakerRename('take', 'You', 'Alicia');
  persistTurnSpeaker('take', 31, 'Speaker 2');
  persistTurnSpeaker('take', 42, 'Bob');
  persistTurnSpeaker('take', 3, 'Never matched');
  await search();
  await confirm();
  expect(saves[0][1]).toMatchObject([
    { sequence_id: 27, speaker: 'Alicia', capture_source: 'mic', speaker_edited: true, text: 'Yes.', audio_start_time: 1.125, audio_end_time: 2 },
    { sequence_id: 31, speaker: 'Speaker 2', capture_source: 'system', speaker_edited: true, text: 'Yes.', audio_start_time: 1.125, audio_end_time: 2 },
    { sequence_id: 42, speaker: 'Bob', speaker_edited: true, capture_source: undefined },
    { speaker: 'Guest', speaker_edited: false, capture_source: undefined },
    { sequence_id: 45, speaker: 'Dana', speaker_edited: false, capture_source: 'system', matched_person_id: 'p1' },
  ]);
  expect(saves[0][1][1].matched_person_id).toBeUndefined();
  expect(localStorage.getItem('meetily-speaker-edits:take')).toBeNull();
});

test('a response with no receipt or a transcript without its own folder cannot clean files', async () => {
  recovery = { status: 'success' };
  await search();
  await confirm();
  metadata = { ...row(), folderPath: undefined };
  await search();
  await confirm();
  expect(cleaned).toEqual([]);
  expect(commands).not.toContain('get_meeting_folder_path');
  expect(saves[1][2]).toBeNull();
});

test('reload during capture or an unknown native state cannot offer recovery', async () => {
  recording = true;
  await search();
  expect(api.recoverableMeetings).toEqual([]);
  recording = false;
  epoch = null; // Starting, or Stop has detached the manager.
  await search();
  expect(api.recoverableMeetings).toEqual([]);
  epoch = 5;
  activeReadFails = true;
  await search();
  expect(api.recoverableMeetings).toEqual([]);
});

test('a stale native epoch retires a confirmation even if the UI missed Start and Stop', async () => {
  await search();
  epoch = 5;
  await confirm();
  await act(async () => { await api.deleteRecoverableMeeting('take'); });
  expect([...attempts, ...saves, ...marked, ...deleted, ...cleaned]).toEqual([]);
  expect(api.recoverableMeetings).toEqual([]);
});

test('a native ownership rejection is not a transcript-only success', async () => {
  await search();
  failRecovery = true;
  await act(async () => { await expect(api.recoverMeeting('take')).rejects.toThrow('Recording state changed'); });
  expect([...saves, ...marked, ...cleaned]).toEqual([]);
});

test('a database failure cannot consume the native receipt', async () => {
  await search();
  persistTurnSpeaker('take', 0, 'Alicia');
  failDatabase = true;
  await act(async () => { await expect(api.recoverMeeting('take')).rejects.toThrow('write failed'); });
  expect([...marked, ...cleaned]).toEqual([]);
  expect(localStorage.getItem('meetily-speaker-edits:take')).toContain('Alicia');
});

test('a new native epoch during the database save prevents marking or cleanup', async () => {
  await search();
  database = gate();
  let pending!: ReturnType<typeof api.recoverMeeting>;
  await act(async () => { pending = api.recoverMeeting('take'); });
  expect(saves.length).toBe(1);
  epoch = 5;
  await act(async () => { database!.release(); expect((await pending).success).toBe(false); });
  expect([...marked, ...cleaned]).toEqual([]);
});

test('a stale cleanup reply cannot drive navigation or show a recovered result', async () => {
  await search();
  cleanup = gate();
  let pending!: ReturnType<typeof api.recoverMeeting>;
  await act(async () => { pending = api.recoverMeeting('take'); });
  expect(cleaned.length).toBe(1);
  epoch = 5;
  await act(async () => { cleanup!.release(); expect((await pending).success).toBe(false); });
  expect(api.recoverableMeetings).toEqual([]);
});

test('a delayed scan cannot re-open the list after a start, even once idle again', async () => {
  scan = gate();
  let pending!: Promise<void>;
  await act(async () => { pending = api.checkForRecoverableTranscripts(); });
  expect(commands).toContain('has_audio_checkpoints');
  canRecoverTranscripts = false;
  await act(async () => { root.update(<Recorder />); });
  canRecoverTranscripts = true;
  await act(async () => { root.update(<Recorder />); });
  await act(async () => { scan!.release(); await pending; });
  expect(api.recoverableMeetings).toEqual([]);
});

test('a stale confirmation cannot save or delete an active meeting', async () => {
  await search();
  recording = true;
  await act(async () => {
    await api.deleteRecoverableMeeting('take');
    expect((await api.recoverMeeting('take')).success).toBe(false);
  });
  expect(commands).not.toContain('recover_audio_from_checkpoints');
  expect([...saves, ...marked, ...deleted, ...cleaned]).toEqual([]);
});

test('a later live update invalidates a previously offered recovery', async () => {
  await search();
  metadata.lastUpdated += 500;
  await act(async () => { expect((await api.recoverMeeting('take')).success).toBe(false); });
  expect(api.recoverableMeetings).toEqual([]);
  expect(commands).not.toContain('recover_audio_from_checkpoints');
  expect([...saves, ...marked, ...cleaned]).toEqual([]);
});

test('an outstanding recovery cannot mark, save or clean after recording becomes busy', async () => {
  await search();
  audio = gate();
  let pending!: ReturnType<typeof api.recoverMeeting>;
  await act(async () => { pending = api.recoverMeeting('take'); });
  expect(commands).toContain('recover_audio_from_checkpoints');
  canRecoverTranscripts = false;
  await act(async () => { root.update(<Recorder />); });
  await act(async () => { audio!.release(); expect((await pending).success).toBe(false); });
  expect([...saves, ...marked, ...cleaned]).toEqual([]);
});
