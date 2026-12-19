import type { Transcript, TranscriptSegmentData } from '@/types';
import { speakerKey } from '@/utils/speakerUtils';

/** Live, paginated and full meeting reads all use the same display projection. */
export function convertTranscriptsToSegments(transcripts: Transcript[]): TranscriptSegmentData[] {
  return transcripts.map(t => ({
    id: t.id,
    timestamp: t.audio_start_time ?? 0,
    missingAudioTime: !Number.isFinite(t.audio_start_time) || (t.audio_start_time ?? 0) < 0,
    endTime: t.audio_end_time,
    text: t.text,
    confidence: t.confidence,
    speaker: t.speaker,
    capture_source: t.capture_source,
  }));
}

export interface Turn extends TranscriptSegmentData {
  memberIds: string[];
}

// Zero is also the playback fallback for an untimed line. Only known,
// valid intervals can establish that two fragments are adjacent.
function endOfTurn(turn: TranscriptSegmentData): number | undefined {
  if (turn.missingAudioTime || !Number.isFinite(turn.timestamp) || turn.timestamp < 0) return;
  if (turn.endTime !== undefined && Number.isFinite(turn.endTime) && turn.endTime > turn.timestamp) {
    return turn.endTime;
  }
}

/** Join adjacent display fragments only within one track. A merge can give a
 * local and a remote speaker the same name without joining their words. */
export function mergeTurns(segments: TranscriptSegmentData[], maxGapSecs = 2.5): Turn[] {
  const out: Turn[] = [];
  const fragments: string[] = [];
  const finishTurn = () => {
    if (!fragments.length) return;
    out[out.length - 1].text = fragments.join(' ').replace(/\s+/g, ' ').trim();
    fragments.length = 0;
  };
  for (const segment of segments) {
    const last = out[out.length - 1];
    const end = last && endOfTurn(last);
    if (end !== undefined && segment.timestamp >= end && segment.timestamp - end <= maxGapSecs &&
        endOfTurn(segment) !== undefined && last.capture_source === segment.capture_source &&
        speakerKey(last.speaker) === speakerKey(segment.speaker)) {
      if (!fragments.length) fragments.push(last.text);
      fragments.push(segment.text);
      last.endTime = segment.endTime;
      last.memberIds.push(segment.id);
      if (segment.confidence != null) last.confidence = Math.min(last.confidence ?? 1, segment.confidence);
    } else {
      finishTurn();
      out.push({ ...segment, memberIds: [segment.id] });
    }
  }
  finishTurn();
  return out;
}
