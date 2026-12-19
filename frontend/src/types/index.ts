import type { ActionItem } from '@/lib/workspace-api';
export interface Message {
  id: string;
  content: string;
  timestamp: string;
}

/** Only set for ASR on an individual capture track. */
export type CaptureSource = 'mic' | 'system';

export interface Transcript {
  id: string;
  text: string;
  timestamp: string; // Wall-clock time (e.g., "14:30:05")
  sequence_id?: number;
  chunk_start_time?: number; // Legacy field
  is_partial?: boolean;
  confidence?: number;
  // NEW: Recording-relative timestamps for playback sync
  audio_start_time?: number; // Seconds from recording start (e.g., 125.3)
  audio_end_time?: number;   // Seconds from recording start (e.g., 128.6)
  duration?: number;          // Segment duration in seconds (e.g., 3.3)
  speaker?: string;
  speaker_edited?: boolean;
  capture_source?: CaptureSource;
  /** Live acoustic match only; permanent links are stored with contacts. */
  matched_person_id?: string;
}

export interface TranscriptUpdate {
  /** Native capture ID, independent of the eventual saved meeting ID. */
  recording_id?: string;
  text: string;
  timestamp: string; // Wall-clock time for reference
  source: string; // Historical field name for the live display label
  capture_source?: CaptureSource;
  matched_person_id?: string;
  sequence_id: number;
  chunk_start_time: number; // Legacy field
  is_partial: boolean;
  confidence: number;
  // NEW: Recording-relative timestamps for playback sync
  audio_start_time: number; // Seconds from recording start
  audio_end_time: number;   // Seconds from recording start
  duration: number;          // Segment duration in seconds
}

export interface Block {
  id: string;
  type: string;
  content: string;
  color: string;
}

export interface Section {
  title: string;
  blocks: Block[];
}

export interface Summary {
  [key: string]: Section;
}

export interface ApiResponse {
  message: string;
  num_chunks: number;
  data: any[];
}

export interface SummaryResponse {
  status: string;
  summary: Summary;
  raw_summary?: string;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
  };
}

// BlockNote-specific types
export type SummaryFormat = 'legacy' | 'markdown' | 'blocknote';

export interface BlockNoteBlock {
  id: string;
  type: string;
  props?: Record<string, any>;
  content?: any[];
  children?: BlockNoteBlock[];
}

export interface SummaryDataResponse {
  markdown?: string;
  summary_json?: BlockNoteBlock[];
  // Legacy format fields
  MeetingName?: string;
  _section_order?: string[];
  [key: string]: any; // For legacy section data
}

// Pagination types for optimized transcript loading
export interface SpeakerLabelCount {
  label: string;
  count: number;
}

export interface MeetingMetadata {
  id: string;
  title: string;
  created_at: string;
  updated_at: string;
  folder_path?: string;
  speaker_label_counts: SpeakerLabelCount[];
}

export interface PaginatedTranscriptsResponse {
  transcripts: Transcript[];
  total_count: number;
  has_more: boolean;
}

/** A display fragment projected by `lib/transcript-turns`. */
export interface TranscriptSegmentData {
  id: string;
  timestamp: number; // audio_start_time in seconds
  missingAudioTime?: boolean;
  endTime?: number; // audio_end_time in seconds
  text: string;
  confidence?: number;
  speaker?: string;
  capture_source?: CaptureSource;
}

export type GlobalSearchResultKind = 'person' | 'meeting' | 'transcript' | 'summary';

export interface GlobalSearchResult {
  kind: GlobalSearchResultKind;
  id: string;
  meetingId?: string;
  personId?: string;
  transcriptId?: string;
  title: string;
  snippet: string;
  timestamp?: string;
  speaker?: string;
  audioStartTime?: number;
  meetingCount?: number;
}

export interface PersonProfileMeeting {
  meetingId: string;
  title: string;
  createdAt: string;
  messageCount: number;
  speakingSeconds: number;
  excerpt?: string;
}

export interface PersonGroupRef {
  id: string;
  name: string;
  color?: string | null;
  meetingCount: number;
}

export interface PersonProfile {
  id: string;
  displayName: string;
  notes?: string;
  email?: string | null;
  company?: string | null;
  role?: string | null;
  phone?: string | null;
  meetingCount: number;
  messageCount: number;
  totalSpeakingSeconds: number;
  firstSeenAt?: string;
  lastSeenAt?: string;
  meetings: PersonProfileMeeting[];
  groups?: PersonGroupRef[];
  /** Items this person owns, each linked back to its meeting. */
  actionItems?: ActionItem[];
}

export interface DetectedSpeaker {
  id: string;
  name: string;
  isUser: boolean;
  segmentCount: number;
  lastSpokeAt?: number;
  colorIndex: number;
}

