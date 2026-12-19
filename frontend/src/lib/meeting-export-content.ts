import { invoke } from '@tauri-apps/api/core';
import { blocksToMarkdown, completeSummaryMarkdown, parseSummaryData } from '@/lib/summary-markdown';
import type { PaginatedTranscriptsResponse, Transcript } from '@/types';

export interface ExportTurn {
  id: string;
  text: string;
  audio_start_time?: number | null;
  speaker?: string | null;
}

/** The count and rows in each page share a native snapshot, but a second
 * request can see a different transcript (e.g. after retranscription). */
export async function readExportTranscripts(meetingId: string): Promise<Transcript[]> {
  const page = async (limit: number) => {
    const result = await invoke<PaginatedTranscriptsResponse>('api_get_meeting_transcripts', {
      meetingId, limit, offset: 0,
    });
    if (!Number.isSafeInteger(result?.total_count) || result.total_count < 0 ||
        !Array.isArray(result.transcripts) || result.transcripts.length !== Math.min(limit, result.total_count) ||
        result.has_more !== (result.total_count > limit)) {
      throw new Error('Could not read the complete transcript. Please try again.');
    }
    return result;
  };

  const first = await page(1);
  const full = first.has_more ? await page(first.total_count) : first;
  if (full.total_count !== first.total_count) {
    throw new Error('The transcript changed during export. Please try again.');
  }
  validateExportTurns(full.transcripts);
  return full.transcripts;
}

export function validateExportTurns(rows: ExportTurn[]): void {
  const seen = new Set<string>();
  for (const row of rows) {
    if (typeof row?.id !== 'string' || !row.id || seen.has(row.id) || typeof row.text !== 'string' ||
        (row.speaker != null && typeof row.speaker !== 'string') ||
        (row.audio_start_time != null && !Number.isFinite(row.audio_start_time))) {
      throw new Error('Could not read the complete transcript.');
    }
    seen.add(row.id);
  }
}

// The display renderer tolerates missing text. When blocks are the only
// saved representation, silently skipping an unreadable node loses content.
function readableInline(value: unknown): boolean {
  if (typeof value === 'string') return true;
  if (Array.isArray(value)) return value.every(readableInline);
  if (!value || typeof value !== 'object') return false;
  return ('text' in value && typeof value.text === 'string') || ('content' in value && readableInline(value.content));
}

function readableBlocks(blocks: unknown): blocks is unknown[] {
  return Array.isArray(blocks) && blocks.every(block => {
    if (!block || (block.children != null && !readableBlocks(block.children))) return false;
    if (block.type !== 'table') return readableInline(block.content);
    const rows: unknown = block.content?.rows;
    return Array.isArray(rows) && rows.every(row => {
      const cells: unknown = row?.cells;
      return Array.isArray(cells) && cells.every(cell => readableInline(Array.isArray(cell) ? cell : cell?.content));
    });
  });
}

export function blocksForExport(blocks: unknown): string {
  if (!readableBlocks(blocks)) {
    throw new Error('Could not read the saved document blocks.');
  }
  return blocksToMarkdown(blocks).trim();
}

/** Keep the fallback local: summary editing and action extraction have
 * their own rules for an empty Markdown field. */
export function summaryForExport(data: unknown): string {
  if (data === null || data === '') return '';
  const value = parseSummaryData(data);
  if (!value) throw new Error('Could not read the saved summary.');
  if (Array.isArray(value)) return blocksForExport(value);
  const markdown = typeof value.markdown === 'string' ? value.markdown.trim() : null;
  if (markdown) return markdown;
  if (value.summary_json != null) return blocksForExport(value.summary_json);
  // A cleared summary can still have an original_markdown or english_cache.
  // Never restore those backups into the exported document.
  if (markdown === '' || Object.keys(value).length === 0) return '';
  for (const [key, section] of Object.entries(value)) {
    if (key === 'english_cache' || key === 'original_markdown' || section?.blocks === undefined) continue;
    const blocks: unknown = section.blocks;
    if (!Array.isArray(blocks) || !blocks.every(block => readableInline(block?.content))) {
      throw new Error('Could not read a saved summary section.');
    }
  }
  const legacy = completeSummaryMarkdown(value).trim();
  if (!legacy) throw new Error('Could not read the saved summary.');
  return legacy;
}
