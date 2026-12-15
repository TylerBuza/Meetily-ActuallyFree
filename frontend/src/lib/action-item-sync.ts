/**
 * Keeps a meeting's action item rows in step with its AI summary.
 *
 * When a summary contains an action section, its items become rows (linked to
 * contacts by Rust) and the section is removed from the summary so the
 * meeting shows each item once. The untrimmed text is kept on the summary as
 * `original_markdown`. Summaries without a recognisable action section are
 * never modified.
 */
import { invoke } from '@tauri-apps/api/core';
import { extractActionItems, fingerprint, locateInTranscript } from '@/lib/action-items';
import { completeSummaryMarkdown, parseSummaryData } from '@/lib/summary-markdown';
import type { SummarySnapshot } from '@/lib/summary-watch';
import { announceChange, listUnsyncedActionMeetings, syncAiActionItems } from '@/lib/workspace-api';

export interface TranscriptLine {
  id: string;
  timestamp: number;
  text: string;
}

type ExtractedSummary = { markdown: string; original_markdown: string };

export async function syncMeetingActionItems(
  meetingId: string,
  snapshot: SummarySnapshot,
  transcript: TranscriptLine[] | 'backfill',
): Promise<{ committed: boolean; summary: ExtractedSummary | null } | undefined> {
  // An ID from the startup list is only a hint. Keep the version and data
  // from the same read, including across the async transcript lookup.
  if (snapshot?.meeting_id !== meetingId || snapshot.status !== 'completed' ||
      snapshot.userEdited !== false || !snapshot.actionVersion) return;
  const { actionVersion } = snapshot;
  const data = parseSummaryData(snapshot.data);
  const markdown = completeSummaryMarkdown(data);
  if (!markdown.trim()) return;
  const result = extractActionItems(markdown);
  if (!result.hadActionSection && transcript !== 'backfill') return;

  const lines = transcript === 'backfill'
    ? (result.hadActionSection ? await transcriptLines(meetingId) : [])
    : transcript;
  const drafts = result.drafts.map((draft) => {
    const located = lines.length ? locateInTranscript(draft.text, lines) : null;
    return { ...draft, audioTime: located?.audioTime ?? null, transcriptId: located?.transcriptId ?? null };
  });
  const summary = result.hadActionSection ? {
    markdown: result.remainingMarkdown,
    original_markdown: typeof data?.original_markdown === 'string' ? data.original_markdown : markdown,
  } : null;
  // The marker-only case uses the same guard. A rejected write must not
  // fall through to an empty extraction or overwrite the open editor.
  const committed = await syncAiActionItems(meetingId, drafts, fingerprint(result.remainingMarkdown), actionVersion, summary);
  if (committed && summary) announceChange('actions', { meetingId, actionVersion, summary });
  return { committed, summary };
}

/**
 * A lost write can also mean an edit or retry. Only accept the exact
 * two-field result stored by extraction for this job (including legacy null IDs).
 */
export async function readCommittedExtraction(source: SummarySnapshot, expected: ExtractedSummary) {
  const { meeting_id: meetingId, process_id: processId } = source;
  if (processId !== null && (typeof processId !== 'string' || !processId.trim())) return;
  const current = await invoke<SummarySnapshot>('api_get_summary', { meetingId });
  if (current?.meeting_id !== meetingId || current.process_id !== processId ||
      current.status !== 'completed' || current.error || current.userEdited !== false || current.actionVersion !== null) return;
  const saved = parseSummaryData(current.data);
  if (saved?.markdown === expected.markdown && saved.original_markdown === expected.original_markdown &&
      Object.keys(saved).length === 2) return saved;
}

const BACKFILL_KEY = 'af-action-backfill-done';
const BACKFILL_LIMIT = 400;
const BACKFILL_TRANSCRIPT_LINES = 4000;

/** The saved transcript, so extracted items can link to the moment they were said. */
async function transcriptLines(meetingId: string): Promise<TranscriptLine[]> {
  try {
    const response = await invoke<{ transcripts: Array<{ id: string; text: string; audio_start_time?: number | null }> }>(
      'api_get_meeting_transcripts',
      { meetingId, limit: BACKFILL_TRANSCRIPT_LINES, offset: 0 },
    );
    return (response?.transcripts ?? []).map((line) => ({ id: line.id, text: line.text, timestamp: line.audio_start_time ?? 0 }));
  } catch {
    return [];
  }
}

/** Reads action items out of meetings summarised before they were records. */
export async function backfillActionItems(): Promise<void> {
  try {
    if (sessionStorage.getItem(BACKFILL_KEY)) return;
    sessionStorage.setItem(BACKFILL_KEY, '1');
  } catch {
    // Without session storage the backfill may simply run again next launch.
  }
  let ids: string[] = [];
  try {
    ids = await listUnsyncedActionMeetings();
  } catch (error) {
    console.warn('[actions] Could not list meetings to backfill', error);
    return;
  }
  for (const meetingId of ids.slice(0, BACKFILL_LIMIT)) {
    try {
      const snapshot = await invoke<SummarySnapshot>('api_get_summary', { meetingId });
      await syncMeetingActionItems(meetingId, snapshot, 'backfill');
    } catch (error) {
      console.warn('[actions] Backfill skipped a meeting', meetingId, error);
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
}
