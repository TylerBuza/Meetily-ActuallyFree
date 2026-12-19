import { encodeExport } from '@/lib/exportSummary';
import { savedMeetingMarkdown } from '@/lib/meeting-export';
import { displayTitle } from '@/lib/meeting-titles';
import type { AutoExportJob, RenderResult } from '@/lib/auto-export';

/** No IPC, picker, editor state or network reads. This runs in a Web Worker. */
export async function renderAutoExport(job: AutoExportJob): Promise<RenderResult> {
  let markdown: string;
  try {
    markdown = savedMeetingMarkdown(job.meeting, job.summary, job.transcripts);
  } catch {
    return { error: 'read' };
  }
  if (job.format === 'pdf' || job.format === 'docx') {
    // Both encoders allocate an object per line. Bound that expansion even
    // for a short summary containing a very large number of newlines.
    let lines = 1;
    for (let i = 0; i < markdown.length; i++) {
      if (markdown[i] === '\n' && ++lines > 75_000) return { error: 'too_large' };
    }
  }
  if (job.format === 'pdf') {
    // The existing Helvetica PDF exporter has WinAnsi glyphs only. Avoid
    // replacing a readable copy with mojibake. ICU can add narrow AM/PM spaces.
    markdown = markdown.replace(/\u202f/g, ' ');
    if (/[^\t\n\r\x20-\x7E\u00A0-\u00FF€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/u.test(markdown)) {
      return { error: 'unsupported' };
    }
  }
  if (job.format === 'docx' && /[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/u.test(markdown)) {
    return { error: 'unsupported' };
  }
  try {
    const title = displayTitle(job.meeting.title, job.meeting.created_at);
    const bytes = await encodeExport(job.format, markdown, title);
    // Apply the native ceiling before crossing IPC, including postMessage.
    return bytes.byteLength > 32 * 1024 * 1024 ? { error: 'too_large' } : { bytes };
  } catch {
    return { error: 'render' };
  }
}
