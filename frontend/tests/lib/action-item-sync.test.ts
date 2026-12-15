import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import type { SummarySnapshot } from '../../src/lib/summary-watch';
import { fingerprint } from '../../src/lib/action-items';

const markdown = 'Kickoff\n\n## Action items\n- Priya Shah: Review the onboarding checklist by Friday';
const current: SummarySnapshot = {
  meeting_id: 'm', process_id: null, status: 'completed', userEdited: false,
  actionVersion: 'version-1', data: { markdown },
};
const calls: Array<[string, any]> = [];
const events: any[] = [];
let snapshot: SummarySnapshot;
let locate: () => Promise<unknown>;
let committed: boolean;

mock.module('@tauri-apps/api/core', () => ({ invoke: async (command: string, args: any) => {
  calls.push([command, args]);
  if (command === 'api_list_unsynced_action_meetings') return ['m'];
  if (command === 'api_get_summary') return snapshot;
  if (command === 'api_get_meeting_transcripts') return locate();
  if (command === 'api_sync_ai_action_items') return committed;
  throw new Error(`Unexpected command: ${command}`);
} }));
const { backfillActionItems, syncMeetingActionItems } = await import('../../src/lib/action-item-sync');
const { onWorkspaceChange } = await import('../../src/lib/workspace-api');
const writes = () => calls.filter(([name]) => name === 'api_sync_ai_action_items' || name === 'api_save_meeting_summary');
const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
let unsubscribe: () => void;

beforeEach(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: new EventTarget() });
  unsubscribe = onWorkspaceChange(['actions'], detail => events.push(detail));
  calls.length = events.length = 0;
  snapshot = current;
  committed = true;
  locate = async () => ({ transcripts: [{ id: 'line', audio_start_time: 42, text: 'Review the onboarding checklist' }] });
});

afterEach(() => {
  unsubscribe();
  if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow);
  else Reflect.deleteProperty(globalThis, 'window');
});

test('a listed meeting now regenerating with edited notes is skipped before transcript or write IPC', async () => {
  snapshot = { ...current, status: 'pending', process_id: 'retry', userEdited: true };
  await backfillActionItems();
  expect(calls.map(([name]) => name)).toEqual(['api_list_unsynced_action_meetings', 'api_get_summary']);
  expect(events).toHaveLength(0);
});

test('edited, interrupted, already synced and mismatched snapshots cannot trigger either write path', async () => {
  for (const change of [
    { userEdited: true }, { userEdited: undefined }, { status: 'cancelled' }, { status: 'failed' },
    { status: 'pending' }, { actionVersion: null }, { meeting_id: 'other' },
  ]) {
    await syncMeetingActionItems('m', { ...current, ...change }, 'backfill');
    await syncMeetingActionItems('m', { ...current, ...change }, []);
  }
  expect(calls).toHaveLength(0);
  expect(events).toHaveLength(0);
});

test('a stale reply after transcript lookup never falls through to an empty sync or an editor change', async () => {
  locate = async () => {
    snapshot = { ...current, process_id: 'new', actionVersion: 'version-2' };
    committed = false;
    return { transcripts: [] };
  };
  await backfillActionItems();
  expect(writes()).toHaveLength(1);
  expect(writes()[0][1].expectedVersion).toBe('version-1');
  expect(writes()[0][1].items).toHaveLength(1);
  expect(events).toHaveLength(0);
});

test('legacy completed backfill commits linked drafts, marker and stripped summary together', async () => {
  snapshot = { ...current, data: JSON.stringify(current.data) };
  await backfillActionItems();
  const summary = { markdown: 'Kickoff', original_markdown: markdown };
  expect(writes()).toEqual([['api_sync_ai_action_items', {
    meetingId: 'm', expectedVersion: 'version-1', sourceFingerprint: fingerprint('Kickoff'), summary,
    items: [{
      ownerLabel: 'Priya Shah', text: 'Review the onboarding checklist', dueText: 'Friday',
      transcriptId: 'line', audioTime: 42,
    }],
  }]]);
  expect(events).toEqual([{ kind: 'actions', meetingId: 'm', actionVersion: 'version-1', summary }]);
});

test('an unrecognised heading only submits the versioned marker, with no rewrite', async () => {
  const text = '## Decisions\nLeave this alone';
  snapshot = { ...current, data: { markdown: text } };
  await backfillActionItems();
  expect(writes()).toEqual([['api_sync_ai_action_items', {
    meetingId: 'm', expectedVersion: 'version-1', sourceFingerprint: fingerprint(text), summary: null, items: [],
  }]]);
  expect(events).toHaveLength(0);
});
