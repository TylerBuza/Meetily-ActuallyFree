/**
 * Exports one or more meetings into a single document: for each meeting its
 * notes, action items, AI summary and transcript (whichever were chosen),
 * under the meeting's title. Uses the same save dialog and formats as a
 * single meeting's export.
 */
import { invoke } from '@tauri-apps/api/core';
import type { MessageKey } from '@/i18n';
import { tNow } from '@/i18n/translate';
import { exportSummaryAs, type ExportFormat } from '@/lib/exportSummary';
import { blocksForExport, readExportTranscripts, summaryForExport, validateExportTurns, type ExportTurn } from '@/lib/meeting-export-content';
import type { SummarySnapshot } from '@/lib/summary-watch';
import { getMeetingNotes, listActionItems } from '@/lib/workspace-api';
import { displayTitle } from '@/lib/meeting-titles';
import { formatDuration, formatWhen, parseDate } from '@/lib/dates';

export type ExportPart = 'notes' | 'actions' | 'summary' | 'transcript';

// A language change can arrive between reads. Keep document headings stable;
// only the picker and its failure notice use the current interface labels.
export const EXPORT_PARTS: Array<{ id: ExportPart; label: string; labelKey: MessageKey }> = [
  { id: 'notes', label: 'Your notes', labelKey: 'home.exportPartNotes' },
  { id: 'actions', label: 'Action items', labelKey: 'home.exportPartActions' },
  { id: 'summary', label: 'AI summary', labelKey: 'home.exportPartSummary' },
  { id: 'transcript', label: 'Transcript', labelKey: 'home.exportPartTranscript' },
];

export interface ExportableMeeting {
  id: string;
  title: string;
  created_at?: string;
  duration_seconds?: number | null;
  groupName?: string | null;
}

function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = String(m).padStart(2, '0');
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

/** Pushes headings down so they sit under the meeting's own sections. */
function demoteHeadings(markdown: string, levels: number): string {
  return markdown.replace(/^(#{1,6})(\s)/gm, (_, hashes: string, space: string) => `${'#'.repeat(Math.min(6, hashes.length + levels))}${space}`);
}

function transcriptBody(rows: ExportTurn[]): string {
  return rows.map((row) => {
    const time = row.audio_start_time != null ? `[${clock(row.audio_start_time)}] ` : '';
    const speaker = row.speaker?.trim() ? `**${row.speaker.trim()}:** ` : '';
    return `${time}${speaker}${row.text.trim()}`;
  }).join('\n\n');
}

async function readSection(meetingId: string, part: ExportPart): Promise<string> {
  switch (part) {
    case 'notes': {
      const notes = await getMeetingNotes(meetingId, { forExport: true });
      if (notes === null) return '';
      // Native omits both optional fields for a cleared notes row.
      if (!notes || typeof notes !== 'object' || (!notes.updatedAt && !('markdown' in notes) && !('json' in notes))) {
        throw new Error('Invalid notes response.');
      }
      const body = notes.markdown?.trim() || (notes.json == null ? '' : blocksForExport(notes.json));
      return demoteHeadings(body, 2);
    }
    case 'actions': {
      const items = await listActionItems({ meetingId });
      return items.map((item) => {
        if (item.meetingId !== meetingId || typeof item.text !== 'string' || typeof item.done !== 'boolean') {
          throw new Error('Invalid action item.');
        }
        const owner = item.personName ?? item.ownerLabel;
        const details = [owner, item.dueText].filter(Boolean).join(', ');
        return `- [${item.done ? 'x' : ' '}] ${item.text}${details ? ` (${details})` : ''}`;
      }).join('\n');
    }
    case 'summary': {
      const snapshot = await invoke<SummarySnapshot>('api_get_summary', { meetingId, forExport: true });
      // A failed/cancelled regeneration may still have the previous result.
      // A completed job with no readable result is not an absent summary.
      if (snapshot?.meeting_id !== meetingId || typeof snapshot.status !== 'string') {
        throw new Error('Invalid summary response.');
      }
      if (snapshot.data == null) {
        const unavailable = ['idle', 'pending', 'processing', 'summarizing', 'cancelled', 'failed', 'error'];
        if (!snapshot.userEdited && unavailable.includes(snapshot.status.toLowerCase())) return '';
        throw new Error('Missing saved summary.');
      }
      return demoteHeadings(summaryForExport(snapshot.data), 2);
    }
    case 'transcript': return transcriptBody(await readExportTranscripts(meetingId));
  }
}

function formatMeeting(
  meeting: ExportableMeeting,
  bodies: Partial<Record<ExportPart, string>>,
  when: (start: Date) => string = formatWhen,
): string {
  const start = parseDate(meeting.created_at);
  const meta = [start ? when(start) : null, formatDuration(meeting.duration_seconds) || null, meeting.groupName || null]
    .filter(Boolean)
    .join(' · ');
  const title = displayTitle(meeting.title, meeting.created_at);
  const sections: string[] = [`# ${title}`];
  if (meta) sections.push(`_${meta}_`);
  for (const { id, label } of EXPORT_PARTS) {
    if (bodies[id]) sections.push(`## ${label}\n\n${bodies[id]}`);
  }
  return sections.join('\n\n');
}

/** Automatic export already has all selected fields from one SQLite snapshot. */
export function savedMeetingMarkdown(meeting: ExportableMeeting, summary: unknown, transcripts: ExportTurn[]): string {
  validateExportTurns(transcripts);
  // A continuously refreshed file needs a date that stays true tomorrow.
  return formatMeeting(meeting, {
    summary: demoteHeadings(summaryForExport(summary), 2),
    transcript: transcriptBody(transcripts),
  }, start => start.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }));
}

export async function meetingMarkdown(meeting: ExportableMeeting, parts: Set<ExportPart>): Promise<string> {
  const bodies: Partial<Record<ExportPart, string>> = {};
  // The batch has one destination. A failed read must stop it before the
  // picker opens, even if earlier meetings were prepared successfully.
  for (const { id, labelKey } of EXPORT_PARTS) {
    if (!parts.has(id)) continue;
    try {
      bodies[id] = await readSection(meeting.id, id);
    } catch (cause) {
      const title = displayTitle(meeting.title, meeting.created_at);
      throw new Error(tNow('home.exportReadFailed', { section: tNow(labelKey), title }), { cause });
    }
  }
  return formatMeeting(meeting, bodies);
}

/**
 * Builds the document and asks where to save it. Returns false if the user
 * cancelled the save dialog.
 */
export async function exportMeetings(
  meetings: ExportableMeeting[],
  parts: Set<ExportPart>,
  format: ExportFormat,
  onProgress?: (done: number, total: number) => void,
): Promise<boolean> {
  const documents: string[] = [];
  for (const [index, meeting] of meetings.entries()) {
    documents.push(await meetingMarkdown(meeting, parts));
    onProgress?.(index + 1, meetings.length);
  }
  const markdown = documents.join('\n\n---\n\n');
  const baseName =
    meetings.length === 1
      ? displayTitle(meetings[0].title, meetings[0].created_at)
      : `Meetings (${meetings.length}) ${new Date().toISOString().slice(0, 10)}`;
  return exportSummaryAs(format, markdown, baseName);
}
