import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { exportMeetings, type ExportPart } from '../../src/lib/meeting-export';
import { getMeetingNotes } from '../../src/lib/workspace-api';

const meetings = [{ id: 'a', title: 'Kickoff' }, { id: 'b', title: 'Design review' }];
const all = new Set<ExportPart>(['notes', 'actions', 'summary', 'transcript']);
const rows = [
  { id: '1', text: 'First line', speaker: 'You + Ana', audio_start_time: 0 },
  { id: '2', text: 'Last line', speaker: 'Speaker 2', audio_start_time: 3723.9 },
];
type ReadArgs = { meetingId: string; limit?: number; forExport?: boolean };
function fixture(command: string, { meetingId, limit = 1 }: ReadArgs) {
  switch (command) {
    case 'api_get_meeting_notes': return { markdown: `Notes ${meetingId}` };
    case 'api_list_action_items': return [{ meetingId, text: 'Check plan', done: true, ownerLabel: 'Ana', dueText: 'Friday' }];
    case 'api_get_summary': return { meeting_id: meetingId, status: 'completed', data: { markdown: `Summary ${meetingId}` } };
    case 'api_get_meeting_transcripts': return { total_count: rows.length, transcripts: rows.slice(0, limit), has_more: limit < rows.length };
    default: throw new Error(`Unexpected read: ${command}`);
  }
}

// Exercise the real workspace reads, format conversion and save/write plugins.
// Only the native IPC boundary is simulated; the destination stays in memory.
let read: (command: string, args: ReadArgs) => unknown;
let destination: string;
let saves: number;
let cancel: boolean;
let writeError: boolean;
beforeEach(() => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
  destination = 'Existing document';
  saves = 0;
  cancel = writeError = false;
  read = fixture;
  mockIPC((command, args) => {
    if (command === 'plugin:dialog|save') {
      saves++;
      return cancel ? null : 'synthetic.md';
    }
    if (command === 'plugin:fs|write_file') {
      if (writeError) throw new Error('Write failed');
      destination = new TextDecoder().decode(args as Uint8Array);
      return;
    }
    return read(command, args as ReadArgs);
  });
});
afterEach(() => {
  clearMocks();
  Reflect.deleteProperty(globalThis, 'window');
});

for (const [failed, section] of [
  ['api_get_meeting_notes', 'notes'], ['api_list_action_items', 'action items'],
  ['api_get_summary', 'summary'], ['api_get_meeting_transcripts', 'transcript'],
]) {
  test(`a failed ${section} read in a later meeting must not overwrite a complete document`, async () => {
    read = (command, args) => {
      if (args.meetingId === 'b' && command === failed) throw new Error('Read failed');
      return fixture(command, args);
    };
    const prepared: number[] = [];
    await expect(exportMeetings(meetings, all, 'markdown', done => prepared.push(done)))
      .rejects.toThrow(new RegExp(`${section}.*Design review`, 'i'));
    expect(prepared).toEqual([1]);
    expect({ saves, destination }).toEqual({ saves: 0, destination: 'Existing document' });
  });
}

test('incomplete or inconsistent transcript pages never count as a successful read', async () => {
  for (const full of [
    { total_count: 3, transcripts: rows, has_more: true }, // grew after counting
    { total_count: 1, transcripts: rows.slice(0, 1), has_more: false },
    { total_count: 2, transcripts: rows.slice(0, 1), has_more: false },
    { total_count: 2, transcripts: rows, has_more: true },
    { total_count: 2, transcripts: [rows[0], rows[0]], has_more: false },
    { total_count: 2, transcripts: [rows[0], { id: '2' }], has_more: false },
    { total_count: 2, has_more: false },
    null,
  ]) {
    read = (command, args) => args.limit === 1 ? fixture(command, args) : full;
    await expect(exportMeetings([meetings[0]], new Set(['transcript']), 'markdown')).rejects.toThrow(/transcript.*Kickoff/i);
  }
  expect(saves).toBe(0);
});

test('invalid replies and content from a different meeting are not empty sections', async () => {
  const cases: Array<[ExportPart, unknown]> = [
    ['transcript', { transcripts: [], has_more: false }],
    ['transcript', { transcripts: [], total_count: -1, has_more: false }],
    ['notes', undefined],
    ['notes', { json: [{ type: 'paragraph', content: 'Good' }, null] }],
    ['notes', { json: [{ content: 'Parent', children: [{ content: [{ text: 42 }] }] }] }],
    ['actions', [{ meetingId: 'b', text: 'Different meeting', done: false }]],
    ['summary', { meeting_id: 'a', status: 'completed', data: null }],
    ['summary', { meeting_id: 'a', status: 'completed', data: { unknown: 'Unrecognized content' } }],
    ['summary', { meeting_id: 'a', status: 'completed', data: { section: { blocks: [{ content: 'OK' }, {}] } } }],
    ['summary', { meeting_id: 'b', status: 'completed', data: { markdown: 'Different meeting' } }],
  ];
  for (const [part, reply] of cases) {
    read = () => reply;
    await expect(exportMeetings([meetings[0]], new Set([part]), 'txt')).rejects.toThrow(/Kickoff/);
  }
  expect(saves).toBe(0);
});

test('only export requests strict stored content reads, including failed jobs with a saved result', async () => {
  read = (command, { meetingId, forExport }) => {
    if (meetingId === 'b') return { meeting_id: meetingId, status: 'failed', data: 'Legacy plain text' };
    if (forExport) throw new Error('Unreadable saved content.');
    return command === 'api_get_meeting_notes'
      ? { updatedAt: '2026-01-01' }
      : { meeting_id: meetingId, status: 'failed', userEdited: false, data: null };
  };
  expect(await getMeetingNotes('a')).toEqual({ updatedAt: '2026-01-01' });
  await expect(exportMeetings(meetings, new Set(['notes']), 'markdown')).rejects.toThrow(/Your notes.*Kickoff/);
  await expect(exportMeetings(meetings, new Set(['summary']), 'markdown')).rejects.toThrow(/AI summary.*Kickoff/);
  expect({ saves, destination }).toEqual({ saves: 0, destination: 'Existing document' });
  expect(await exportMeetings([meetings[1]], new Set(['summary']), 'markdown')).toBe(true);
  expect(destination).toContain('## AI summary\n\nLegacy plain text');
});

test('empty and unavailable sections keep the title; unselected sections are not read', async () => {
  read = (command, { meetingId }) => {
    switch (command) {
      case 'api_get_meeting_notes': return meetingId === 'a' ? null : { updatedAt: '2026-01-01' };
      case 'api_list_action_items': return [];
      case 'api_get_summary': return { meeting_id: meetingId, status: meetingId === 'a' ? 'idle' : 'pending', data: null };
      case 'api_get_meeting_transcripts': return { total_count: 0, transcripts: [], has_more: false };
    }
  };
  expect(await exportMeetings(meetings, all, 'markdown')).toBe(true);
  expect(destination).toBe('# Kickoff\n\n---\n\n# Design review');
  const reads: string[] = [];
  read = (command, { meetingId }) => {
    reads.push(command);
    return { meeting_id: meetingId, status: 'completed', data: { markdown: ' ', original_markdown: 'Old actions' } };
  };
  expect(await exportMeetings([meetings[0]], new Set(['summary']), 'markdown')).toBe(true);
  expect(reads).toEqual(['api_get_summary']);
  expect(destination).toBe('# Kickoff');
});

test('one file includes saved blocks, restored summaries, actions and the last original transcript line', async () => {
  const blocks = [
    { type: 'heading', props: { level: 1 }, content: [{ text: 'Decision' }] },
    { type: 'table', content: { rows: [{ cells: [[{ text: 'Next step' }], { content: [{ text: 'Proceed' }] }] }] } },
  ];
  read = (command, args) => {
    if (command === 'api_get_meeting_notes' && args.meetingId === 'a') return { json: blocks };
    if (command === 'api_get_summary') {
      const data = args.meetingId === 'a'
        ? { markdown: '', summary_json: blocks }
        : JSON.stringify({ section: { title: 'Plan', blocks: [{ content: 'Restored' }] } });
      return { meeting_id: args.meetingId, status: 'failed', data };
    }
    return fixture(command, args);
  };
  expect(await exportMeetings(meetings, all, 'json')).toBe(true);
  expect(saves).toBe(1);
  const [first, second] = JSON.parse(destination).markdown.split('\n\n---\n\n');
  expect(first).toContain('## Your notes\n\n### Decision');
  expect(first).toContain('## AI summary\n\n### Decision');
  expect(first).toContain('| Next step | Proceed |');
  expect(first).toContain('[00:00] **You + Ana:** First line');
  expect(second).toContain('## Your notes\n\nNotes b');
  expect(second).toContain('- [x] Check plan (Ana, Friday)');
  expect(second).toContain('## AI summary\n\n#### Plan\n\nRestored');
  expect(second).toEndWith('[1:02:03] **Speaker 2:** Last line');
});

test('the text and Word encoders receive the prepared document', async () => {
  expect(await exportMeetings(meetings, all, 'txt')).toBe(true);
  expect(destination).toContain('Notes b');
  expect(destination).toContain('[1:02:03] Speaker 2: Last line');
  expect(await exportMeetings(meetings, all, 'docx')).toBe(true);
  expect(destination).toStartWith('PK');
  expect(destination).toContain('word/document.xml');
});

test('cancelling the picker and failing to write do not report success', async () => {
  cancel = true;
  expect(await exportMeetings(meetings, all, 'txt')).toBe(false);
  cancel = false;
  writeError = true;
  await expect(exportMeetings(meetings, all, 'txt')).rejects.toThrow('Write failed');
  expect(destination).toBe('Existing document');
});

const messages: string[] = [];
mock.module('sonner', () => ({ toast: {
  success: (message: string) => messages.push(message),
  error: (message: string, options: { description: string }) => messages.push(`${message}: ${options.description}`),
} }));
const wrap = ({ children }: React.PropsWithChildren) => <>{children}</>;
mock.module('@/components/ui/dialog', () => ({
  Dialog: wrap, DialogContent: wrap, DialogDescription: wrap, DialogFooter: wrap, DialogHeader: wrap, DialogTitle: wrap,
}));
mock.module('@/components/ui/checkbox', () => ({ Checkbox: () => null }));
const { ExportMeetingsDialog } = await import('../../src/components/meetings/ExportMeetingsDialog');

test('the dialog names the failed meeting and section and only reports success on a saved retry', async () => {
  let root!: ReturnType<typeof create>;
  const openChanges: boolean[] = [];
  await act(async () => {
    root = create(<ExportMeetingsDialog meetings={meetings} open onOpenChange={open => openChanges.push(open)} />);
  });
  const run = () => act(async () => {
    root.root.findAllByType('button').find(button => button.children.includes('Export'))!.props.onClick();
  });
  try {
    read = (command, args) => {
      if (args.meetingId === 'b' && command === 'api_get_summary') throw new Error('Synthetic read error');
      return fixture(command, args);
    };
    await run();
    expect(messages).toEqual([expect.stringMatching(/Export failed: .*AI summary.*Design review.*No file was saved/)]);
    expect(openChanges).toEqual([]);
    expect(saves).toBe(0);
    read = fixture;
    await run();
    expect(messages[1]).toBe('2 meetings exported');
    expect(openChanges).toEqual([false]);
    expect(destination).toStartWith('%PDF');
  } finally {
    await act(async () => root.unmount());
  }
});
