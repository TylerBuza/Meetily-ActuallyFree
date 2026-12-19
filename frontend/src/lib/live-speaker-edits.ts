import type { CaptureSource, Transcript } from '@/types';
import { replaceSpeakerComponent, splitSpeakerLabel } from '@/utils/speakerUtils';

/** Meeting-scoped display edits. Keep native source labels intact and replay edits
 * over live history and crash recovery using sequence IDs (UI IDs change on reload).
 * Persist before changing the UI so a failed storage write cannot look successful.
 */
type Edits = { aliases: Record<string, string>; turns: Record<string, string> };
const key = (id: string) => `meetily-speaker-edits:${id}`;

export function clearSpeakerEdits(id: string) {
  try {
    localStorage.removeItem(key(id));
  } catch (error) {
    console.warn('Could not clear the speaker edit journal:', error);
  }
}

export function activeSpeakerMeeting(): string | null {
  return typeof sessionStorage === 'undefined' ? null : sessionStorage.getItem('indexeddb_current_meeting_id');
}

function read(id: string): Edits {
  const value = localStorage.getItem(key(id));
  if (!value) return { aliases: {}, turns: {} };
  const parsed = JSON.parse(value) as Edits;
  for (const map of [parsed.aliases, parsed.turns]) {
    if (!map || typeof map !== 'object' || Array.isArray(map) || Object.values(map).some(v => typeof v !== 'string')) {
      throw new Error('Invalid saved speaker edits');
    }
  }
  return parsed;
}

/** An intentional merge into a generated label and an explicit blank are edits
 * too. Keep this evidence separate from the track and the resulting spelling. */
export function liveSpeakerFields(
  id: string | null, sequence: number | undefined, label?: string, track?: CaptureSource, profileId?: string,
): Pick<Transcript, 'speaker' | 'speaker_edited' | 'capture_source' | 'matched_person_id'> {
  const capture_source = track === 'mic' || track === 'system' ? track : undefined;
  const fallback = capture_source === 'mic' ? 'You' : capture_source === 'system' ? 'Guest' : undefined;
  const raw = label?.trim() ? label : fallback;
  if (id) {
    try {
      const edits = read(id);
      if (sequence !== undefined && Object.hasOwn(edits.turns, String(sequence))) {
        return { speaker: edits.turns[String(sequence)] || undefined, speaker_edited: true, capture_source };
      }
      const parts = raw ? splitSpeakerLabel(raw) : [];
      if (parts.some(part => Object.hasOwn(edits.aliases, part))) {
        // Aliases are flattened at edit time. The user can reuse an earlier
        // name for a different speaker, so a second lookup would change it.
        const mapped = parts.map(part => Object.hasOwn(edits.aliases, part) ? edits.aliases[part] : part);
        return { speaker: [...new Set(mapped)].join(' + '), speaker_edited: true, capture_source };
      }
    } catch (error) {
      // Preserve the words and original evidence if a journal cannot be
      // read. Writes still refuse to overwrite the damaged journal.
      console.warn('Could not restore speaker edits:', error);
    }
  }
  return {
    speaker: raw,
    speaker_edited: false,
    capture_source,
    matched_person_id: capture_source === 'system' && label?.trim() ? profileId : undefined,
  };
}

export function editedSpeaker(id: string | null, sequence: number, source?: string): string | undefined {
  return liveSpeakerFields(id, sequence, source).speaker;
}

export function persistSpeakerRename(id: string, from: string, to: string): Record<string, string> {
  const edits = read(id);
  // Flatten aliases once; resolving a chain can cycle when a name is restored.
  for (const [raw, name] of Object.entries(edits.aliases)) edits.aliases[raw] = replaceSpeakerComponent(name, from, to);
  for (const [turn, name] of Object.entries(edits.turns)) edits.turns[turn] = replaceSpeakerComponent(name, from, to);
  // A reused display name may also be a *raw* label already mapped to
  // somebody else. Only change the aliases currently displaying `from`.
  if (!Object.hasOwn(edits.aliases, from)) {
    Object.defineProperty(edits.aliases, from, { value: to, enumerable: true, writable: true, configurable: true });
  }
  localStorage.setItem(key(id), JSON.stringify(edits));
  return edits.aliases;
}

export function persistTurnSpeaker(id: string, sequence: number, speaker: string) {
  const edits = read(id);
  edits.turns[String(sequence)] = speaker;
  localStorage.setItem(key(id), JSON.stringify(edits));
}
