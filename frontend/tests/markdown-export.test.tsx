import React from 'react';
import { act, create } from 'react-test-renderer';
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
const exported: string[] = [];
const copied: string[] = [];
const errors: string[] = [];
const rows = [
  { id: '1', speaker: 'You + Alice + Speaker 2', audio_start_time: 11, text: 'First line' },
  { id: '2', speaker: 'Alice', audio_start_time: 12, text: 'Second line' },
];
let truncate = false;
let reads = 0;
mock.module('@tauri-apps/api/core', () => ({ invoke: async (_: string, { limit }: { limit: number }) => {
  reads++;
  return { total_count: rows.length, transcripts: rows.slice(0, truncate ? 1 : limit), has_more: limit < rows.length };
} }));
mock.module('@/lib/exportSummary', () => ({ exportSummaryAs: async (_: string, text: string) => {
  exported.push(text);
  return true;
} }));
mock.module('@/hooks/useUserName', () => ({ useUserName: () => 'Tyler' }));
mock.module('@/lib/analytics', () => ({ default: { trackFeatureUsed: async () => {}, trackCopy: async () => {} } }));
mock.module('sonner', () => ({ toast: { error: (message: string) => errors.push(message), success() {} } }));
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { clipboard: { writeText: async (text: string) => copied.push(text) } } });
const { useCopyOperations } = await import('../src/hooks/meeting-details/useCopyOperations');
let hook!: ReturnType<typeof useCopyOperations>;
let root: ReturnType<typeof create>;
function Probe() {
  hook = useCopyOperations({
    meeting: { id: 'm1', title: 'Meeting', created_at: '2026-10-06T12:00:00Z' },
    aiSummary: { decisions: { title: 'Decisions', blocks: [{ id: 'd', type: 'text', content: 'Start now', color: '' }] } },
  });
  return null;
}
beforeEach(async () => {
  truncate = false;
  exported.length = copied.length = errors.length = reads = 0;
  await act(async () => { root = create(<Probe />); });
});
afterEach(async () => { await act(async () => root.unmount()); });

test('only Markdown gets frontmatter and per-component links; clipboard and TXT retain attribution', async () => {
  expect(await hook.handleExportMeeting('transcript', 'markdown', 'obsidian')).toBe(true);
  expect(reads).toBe(2);
  expect(exported[0].startsWith('---\n')).toBe(true);
  expect(exported[0]).toContain('  - "[[Alice]]"');
  expect(exported[0]).not.toContain('[[You');
  expect(exported[0]).toContain('Tyler (You) + [[Alice]] + Speaker 2');
  await hook.handleExportMeeting('transcript', 'txt', 'obsidian');
  await hook.handleExportMeeting('transcript', 'clipboard', 'obsidian');
  expect(exported[1]).toBe(copied[0]);
  expect(exported[1]).not.toContain('[[Alice]]');
  expect(exported[1]).not.toContain('meeting_id:');
  expect(exported[1]).toContain('Tyler (You) + Alice + Speaker 2');
});

test('partial pages block single-meeting files, clipboard export and direct transcript copy', async () => {
  truncate = true;
  expect(await hook.handleExportMeeting('both', 'markdown')).toBe(false);
  expect(await hook.handleExportMeeting('transcript', 'clipboard')).toBe(false);
  await hook.handleCopyTranscript();
  expect(errors).toEqual(['Export failed', 'Export failed', 'Could not copy the transcript']);
  expect(exported).toEqual([]);
  expect(copied).toEqual([]);
});

test('a summary-only text export uses the current summary without requesting the transcript', async () => {
  expect(await hook.handleExportMeeting('summary', 'txt')).toBe(true);
  expect(reads).toBe(0);
  expect(exported[0]).toContain('Start now');
  expect(exported[0]).not.toContain('First line');
});
