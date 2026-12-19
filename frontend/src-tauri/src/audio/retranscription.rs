// Retranscription module - allows re-processing stored audio with different settings

use crate::audio::decoder::decode_audio_file;
use crate::audio::vad::get_speech_chunks_with_thresholds_and_progress;
use super::capture_source::{CaptureSource, RecordingAudio};
use super::common::{create_transcript_segment, split_segment_at_silence, write_transcripts_json};
use crate::api::TranscriptSegment;
use crate::config::{DEFAULT_WHISPER_MODEL, DEFAULT_PARAKEET_MODEL};
use crate::database::models::DateTimeUtc;
use crate::database::repositories::transcript::{insert_segment, speaker_turns, SpeakerTurn, TurnSpan};
use crate::database::repositories::vocabulary::VocabularyRepository;
use crate::parakeet_engine::ParakeetEngine;
use crate::state::AppState;
use crate::whisper_engine::WhisperEngine;
use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use log::{debug, error, info, warn};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager, Runtime};

/// Global flag to track if retranscription is in progress
static RETRANSCRIPTION_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

/// Global flag to signal cancellation
static RETRANSCRIPTION_CANCELLED: AtomicBool = AtomicBool::new(false);
// Serialize cancellation with ownership changes so a stale UI cannot cancel
// the next meeting's retranscription after its own job has finished.
static RETRANSCRIPTION_MEETING: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

/// RAII guard for RETRANSCRIPTION_IN_PROGRESS flag
/// Ensures flag is cleared even if retranscription panics or returns early
struct RetranscriptionGuard;

impl RetranscriptionGuard {
    /// Create guard and set flag atomically
    fn acquire(meeting_id: &str) -> Result<Self, String> {
        let mut owner = RETRANSCRIPTION_MEETING.lock().unwrap();
        if RETRANSCRIPTION_IN_PROGRESS
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_err()
        {
            return Err("Retranscription already in progress".to_string());
        }
        *owner = Some(meeting_id.to_owned());
        RETRANSCRIPTION_CANCELLED.store(false, Ordering::SeqCst);
        Ok(RetranscriptionGuard)
    }
}

impl Drop for RetranscriptionGuard {
    fn drop(&mut self) {
        let mut owner = RETRANSCRIPTION_MEETING.lock().unwrap();
        *owner = None;
        RETRANSCRIPTION_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

/// VAD redemption time in milliseconds - bridges natural pauses in speech
/// Batch processing needs longer redemption (2000ms) than the live pipeline
/// because the entire file is processed at once and short redemption fragments
/// speech at every natural sentence/topic pause (500ms-2s)
const VAD_REDEMPTION_TIME_MS: u32 = 2000;

/// Progress update emitted during retranscription
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetranscriptionProgress {
    pub meeting_id: String,
    pub stage: String, // "decoding", "transcribing", "saving"
    pub progress_percentage: u32,
    pub message: String,
}

/// Result of retranscription
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetranscriptionResult {
    pub meeting_id: String,
    pub segments_count: usize,
    pub duration_seconds: f64,
    pub language: Option<String>,
}

/// Error during retranscription
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetranscriptionError {
    pub meeting_id: String,
    pub error: String,
}

/// Check if retranscription is currently in progress
pub fn is_retranscription_in_progress() -> bool {
    RETRANSCRIPTION_IN_PROGRESS.load(Ordering::SeqCst)
}

/// Cancel ongoing retranscription
pub fn cancel_retranscription() {
    RETRANSCRIPTION_CANCELLED.store(true, Ordering::SeqCst);
}

/// Start retranscription of a meeting's audio
async fn start_retranscription<R: Runtime>(
    _guard: RetranscriptionGuard,
    app: AppHandle<R>,
    meeting_id: String,
    meeting_folder_path: String,
    language: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    vocabulary: Option<String>,
) -> Result<RetranscriptionResult> {
    let use_parakeet = provider.as_deref() == Some("parakeet");
    let batch_lease = super::common::acquire_stt_batch_lease().await;
    let result = run_retranscription(
        app.clone(),
        meeting_id.clone(),
        meeting_folder_path,
        language,
        model,
        provider,
        vocabulary,
    )
    .await;
    drop(batch_lease);

    // Unload the engine after the batch job (success, failure, or cancellation)
    super::common::unload_engine_after_batch(use_parakeet).await;

    // Guard will automatically clear flag on drop
    // No need for manual: RETRANSCRIPTION_IN_PROGRESS.store(false, Ordering::SeqCst);

    match &result {
        Ok(res) => {
            let _ = app.emit(
                "retranscription-complete",
                serde_json::json!({
                    "meeting_id": res.meeting_id,
                    "segments_count": res.segments_count,
                    "duration_seconds": res.duration_seconds,
                    "language": res.language
                }),
            );
        }
        Err(e) => {
            let _ = app.emit(
                "retranscription-error",
                RetranscriptionError {
                    meeting_id: meeting_id.clone(),
                    error: e.to_string(),
                },
            );
        }
    }

    result
}

struct RetranscriptionSource {
    path: PathBuf,
    label: &'static str,
    capture_source: Option<CaptureSource>,
    positive_threshold: f32,
    negative_threshold: f32,
}

fn retranscription_sources(recording: RecordingAudio) -> Vec<RetranscriptionSource> {
    match recording {
        RecordingAudio::Separate { mic, system, .. } => vec![
            RetranscriptionSource {
                path: mic,
                label: "microphone",
                capture_source: Some(CaptureSource::Mic),
                positive_threshold: 0.20,
                negative_threshold: 0.10,
            },
            RetranscriptionSource {
                path: system,
                label: "system audio",
                capture_source: Some(CaptureSource::System),
                positive_threshold: 0.50,
                negative_threshold: 0.35,
            },
        ],
        RecordingAudio::Mixed(path) => vec![RetranscriptionSource {
            path,
            label: "mixed audio",
            capture_source: None,
            positive_threshold: 0.50,
            negative_threshold: 0.35,
        }],
    }
}

// Keep each accepted ASR result with its VAD boundaries and track through
// filtering and splitting. A skipped chunk must never shift later labels.
struct AcceptedTurn {
    text: String,
    start_ms: f64,
    end_ms: f64,
    capture_source: Option<CaptureSource>,
}

/// The dialog may have been opened on a different meeting. Check the folder
/// here, after waiting for any earlier batch job and before reading audio.
async fn recording_for_meeting(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
    folder: &Path,
) -> Result<RecordingAudio> {
    let saved: Option<String> = sqlx::query_scalar("SELECT folder_path FROM meetings WHERE id = ?")
        .bind(meeting_id)
        .fetch_one(pool)
        .await?;
    anyhow::ensure!(
        !folder.as_os_str().is_empty() && saved.as_deref().map(Path::new) == Some(folder),
        "The selected recording folder does not belong to this meeting"
    );
    let folder = folder.to_owned();
    tokio::task::spawn_blocking(move || RecordingAudio::in_folder(&folder)).await?
}

fn create_source_labeled_segments(
    transcripts: &[AcceptedTurn],
    recording_started_at: DateTime<Utc>,
) -> Result<Vec<TranscriptSegment>> {
    // Splitting a long turn can place its last fragment after a reply on
    // the other track. Keep the accepted order for exactly simultaneous turns.
    let mut ordered: Vec<_> = transcripts.iter().collect();
    ordered.sort_by(|a, b| a.start_ms.total_cmp(&b.start_ms));
    ordered.into_iter()
        .map(|turn| {
            create_transcript_segment(
                &turn.text, turn.start_ms, turn.end_ms, recording_started_at, turn.capture_source,
            )
        })
        .collect()
}

fn restore_speaker_edit(segment: &mut TranscriptSegment, previous: &[SpeakerTurn]) {
    let (Some(start), Some(end)) = (segment.audio_start_time, segment.audio_end_time) else {
        return;
    };
    let Some(line) = TurnSpan::seconds(start, end) else { return };

    // Rows arrive in start order. Require one unambiguous label covering at
    // least half the new turn. Combine adjacent spans without double counting.
    // NULL-to-NULL retains legacy mixed-file names. NULL never identifies
    // which of two separate files produced a legacy name (even "You + Alice").
    let mut candidate: Option<&SpeakerTurn> = None;
    let mut through = line.start;
    let mut covered = 0;
    for row in previous {
        let Some(span) = TurnSpan::of(row) else { continue };
        if span.start >= line.end {
            break;
        }
        let Some(overlap) = line.intersect(span) else { continue };
        if overlap.duration() <= 50 {
            continue;
        }
        if row.capture_source != segment.capture_source {
            // The mix also contains speech from both dedicated files. A
            // concurrent legacy edit cannot identify whose words survived.
            if segment.capture_source.is_none() {
                return;
            }
            continue;
        }
        // Known tracks have edit tracking. A guessed profile or composite is
        // not an override. Older single-file imports only have their labels.
        let legacy_name = row.capture_source.is_none()
            && row.keep_label()
            && row.speaker.as_deref().is_some_and(|label| {
                !label.trim().eq_ignore_ascii_case("unknown") && !label.contains(" + ")
            });
        if !row.speaker_edited && !legacy_name {
            return;
        }
        if let Some(other) = candidate {
            if other.speaker != row.speaker {
                return;
            }
        }
        if candidate.is_none() || row.speaker_edited {
            candidate = Some(row);
        }
        covered += overlap.end.saturating_sub(through.max(overlap.start));
        through = through.max(overlap.end);
    }
    if let Some(row) = candidate.filter(|_| covered >= line.duration().div_ceil(2)) {
        segment.speaker = row.speaker.clone();
        segment.speaker_edited = row.speaker_edited;
    }
}

async fn replace_transcripts(
    pool: &sqlx::SqlitePool,
    meeting_id: &str,
    segments: &mut [TranscriptSegment],
    repair_start: Option<DateTime<Utc>>,
) -> Result<()> {
    anyhow::ensure!(!segments.is_empty(), "No transcript was produced; kept the existing transcript");
    let mut tx = pool.begin().await?;
    // Read inside the replacement transaction. A failed read or concurrent
    // edit must not turn into a successful replacement with lost overrides.
    let previous = speaker_turns(&mut tx, meeting_id).await?;
    if previous.is_empty() {
        sqlx::query("SELECT 1 FROM meetings WHERE id = ?")
            .bind(meeting_id)
            .fetch_one(&mut *tx)
            .await?;
    }
    let mut remaining = previous.as_slice();
    for segment in segments.iter_mut() {
        if let Some(start) = segment.audio_start_time {
            // Both lists are chronological. Drop only expired prefixes: a
            // long earlier turn can still contain a short overlapping reply.
            while let Some(first) = remaining.first() {
                if first.interval().is_some_and(|(_, end)| end > start) {
                    break;
                }
                remaining = &remaining[1..];
            }
        }
        restore_speaker_edit(segment, remaining);
    }

    let removed = crate::database::repositories::person::removed_speaker_names(
        &previous, segments.iter().filter_map(|s| s.speaker.as_deref()),
    );
    if let Some(recording_started_at) = repair_start {
        sqlx::query("UPDATE meetings SET created_at = ? WHERE id = ?")
            .bind(recording_started_at)
            .bind(meeting_id)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM transcripts WHERE meeting_id = ?")
        .bind(meeting_id)
        .execute(&mut *tx)
        .await?;
    for segment in segments {
        insert_segment(&mut tx, meeting_id, &segment.id, &segment.timestamp, segment).await?;
    }
    crate::database::repositories::person::PeopleRepository::unlink_removed_speakers(
        &mut tx, meeting_id, removed,
    ).await?;
    tx.commit().await?;
    Ok(())
}

/// Internal function to run retranscription
async fn run_retranscription<R: Runtime>(
    app: AppHandle<R>,
    meeting_id: String,
    meeting_folder_path: String,
    language: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    vocabulary: Option<String>,
) -> Result<RetranscriptionResult> {
    let app_state = app
        .try_state::<AppState>()
        .ok_or_else(|| anyhow!("App state not available"))?;
    let pool = app_state.db_manager.pool();
    let folder_path = PathBuf::from(&meeting_folder_path);
    let recording = recording_for_meeting(pool, &meeting_id, &folder_path).await?;
    let audio_filename = recording.playback()
        .and_then(Path::file_name)
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_owned();
    let sources = retranscription_sources(recording);

    // Determine which provider to use (default to whisper)
    let use_parakeet = provider.as_deref() == Some("parakeet");

    info!(
        "Starting retranscription for meeting {} with language {:?}, model {:?}, provider {:?}",
        meeting_id, language, model, provider
    );

    let source_count = sources.len();
    let mut duration_seconds = 0.0f64;
    let mut speech_segments = Vec::new();

    // Retained source tracks prevent one speaker from masking the other. Older
    // recordings fall back to the mixed playback file.
    for (source_index, source) in sources.into_iter().enumerate() {
        if RETRANSCRIPTION_CANCELLED.load(Ordering::SeqCst) {
            return Err(anyhow!("Retranscription cancelled"));
        }

        emit_progress(
            &app,
            &meeting_id,
            "decoding",
            (5.0 + (source_index as f32 / source_count as f32) * 20.0) as u32,
            &format!("Decoding {}...", source.label),
        );

        let path_for_decode = source.path.clone();
        let decoded = tokio::task::spawn_blocking(move || decode_audio_file(&path_for_decode))
            .await
            .map_err(|e| anyhow!("Decode task panicked: {}", e))??;
        duration_seconds = duration_seconds.max(decoded.duration_seconds);
        info!(
            "Decoded {}: {:.2}s, {}Hz, {} channels",
            source.label, decoded.duration_seconds, decoded.sample_rate, decoded.channels
        );

        let audio_samples = tokio::task::spawn_blocking(move || decoded.to_whisper_format())
            .await
            .map_err(|e| anyhow!("Resample task panicked: {}", e))?;
        let app_for_vad = app.clone();
        let meeting_id_for_vad = meeting_id.clone();
        let source_label = source.label;
        let capture_source = source.capture_source;
        let positive_threshold = source.positive_threshold;
        let negative_threshold = source.negative_threshold;
        let source_progress_span = 20.0 / source_count as f32;
        let source_progress_start = 5.0
            + source_index as f32 * source_progress_span
            + source_progress_span / 2.0;
        let vad_progress_span = source_progress_span / 2.0;

        let mut source_segments = tokio::task::spawn_blocking(move || {
            get_speech_chunks_with_thresholds_and_progress(
                &audio_samples,
                VAD_REDEMPTION_TIME_MS,
                positive_threshold,
                negative_threshold,
                |vad_progress, segments_found| {
                    emit_progress(
                        &app_for_vad,
                        &meeting_id_for_vad,
                        "vad",
                        (source_progress_start
                            + vad_progress_span * vad_progress as f32 / 100.0)
                            as u32,
                        &format!(
                            "Detecting {} speech... {}% ({} found)",
                            source_label, vad_progress, segments_found
                        ),
                    );
                    !RETRANSCRIPTION_CANCELLED.load(Ordering::SeqCst)
                },
            )
        })
        .await
        .map_err(|e| anyhow!("VAD task panicked: {}", e))?
        .map_err(|e| anyhow!("VAD processing failed for {}: {}", source_label, e))?;

        info!("VAD detected {} {} segments", source_segments.len(), source_label);
        speech_segments.extend(
            source_segments
                .drain(..)
                .map(|segment| (segment, capture_source)),
        );
    }

    speech_segments.sort_by(|a, b| {
        a.0.start_timestamp_ms
            .partial_cmp(&b.0.start_timestamp_ms)
            .unwrap_or(std::cmp::Ordering::Equal)
    });

    let total_segments = speech_segments.len();
    info!("VAD detected {} speech segments (redemption_time={}ms)", total_segments, VAD_REDEMPTION_TIME_MS);

    // Diagnostic: log segment duration distribution
    if !speech_segments.is_empty() {
        let durations_ms: Vec<f64> = speech_segments.iter()
            .map(|(s, _)| s.end_timestamp_ms - s.start_timestamp_ms)
            .collect();
        let total_speech_ms: f64 = durations_ms.iter().sum();
        let avg_duration = total_speech_ms / durations_ms.len() as f64;
        let min_duration = durations_ms.iter().cloned().fold(f64::INFINITY, f64::min);
        let max_duration = durations_ms.iter().cloned().fold(f64::NEG_INFINITY, f64::max);
        info!(
            "VAD segment stats: avg={:.0}ms, min={:.0}ms, max={:.0}ms, total_speech={:.1}s/{:.1}s ({:.0}%)",
            avg_duration, min_duration, max_duration,
            total_speech_ms / 1000.0, duration_seconds,
            (total_speech_ms / 1000.0 / duration_seconds) * 100.0
        );
        // Log first 10 segments for detailed inspection
        for (i, (seg, capture_source)) in speech_segments.iter().take(10).enumerate() {
            let dur = seg.end_timestamp_ms - seg.start_timestamp_ms;
            debug!("  Segment {}: {:.0}ms-{:.0}ms ({:.0}ms, {} samples, {:?})",
                i, seg.start_timestamp_ms, seg.end_timestamp_ms, dur, seg.samples.len(), capture_source);
        }
        if total_segments > 10 {
            debug!("  ... and {} more segments", total_segments - 10);
        }
    }

    if total_segments == 0 {
        warn!("No speech detected in audio");
        return Err(anyhow!("No speech detected in audio file"));
    }

    emit_progress(&app, &meeting_id, "transcribing", 25, "Loading transcription engine...");

    // Initialize the appropriate engine once (not per-segment)
    let whisper_engine = if !use_parakeet {
        Some(get_or_init_whisper(&app, model.as_deref()).await?)
    } else {
        None
    };
    let parakeet_engine = if use_parakeet {
        Some(get_or_init_parakeet(&app, model.as_deref()).await?)
    } else {
        None
    };

    // Split very long segments at silence boundaries for better transcription quality.
    // Hard cuts at arbitrary sample positions lose words at boundaries. Instead, scan
    // for the lowest-energy window near the target split point and cut there.
    const MAX_SEGMENT_SAMPLES: usize = 25 * 16000; // 25 seconds at 16kHz

    let mut processable_segments = Vec::new();
    for (segment, capture_source) in &speech_segments {
        if segment.samples.len() > MAX_SEGMENT_SAMPLES {
            debug!(
                "Splitting large segment ({:.0}ms, {} samples) at silence boundaries",
                segment.end_timestamp_ms - segment.start_timestamp_ms,
                segment.samples.len()
            );

            let sub_segments = split_segment_at_silence(segment, MAX_SEGMENT_SAMPLES);
            debug!("Split into {} sub-segments", sub_segments.len());
            processable_segments.extend(
                sub_segments
                    .into_iter()
                    .map(|segment| (segment, *capture_source)),
            );
        } else {
            processable_segments.push((segment.clone(), *capture_source));
        }
    }

    let processable_count = processable_segments.len();
    info!("Processing {} segments (after splitting)", processable_count);

    // Process each speech segment with progress updates
    let mut all_transcripts = Vec::new();
    let mut total_confidence = 0.0f32;

    for (i, (segment, capture_source)) in processable_segments.iter().enumerate() {
        // Check for cancellation before each segment
        if RETRANSCRIPTION_CANCELLED.load(Ordering::SeqCst) {
            return Err(anyhow!("Retranscription cancelled"));
        }

        // Calculate progress (25% to 80% range for transcription)
        let progress = 25 + ((i as f32 / processable_count as f32) * 55.0) as u32;
        let segment_duration_sec = (segment.end_timestamp_ms - segment.start_timestamp_ms) / 1000.0;
        emit_progress(
            &app,
            &meeting_id,
            "transcribing",
            progress,
            &format!(
                "Transcribing segment {} of {} ({:.1}s)...",
                i + 1,
                processable_count,
                segment_duration_sec
            ),
        );

        // Skip very short segments (< 100ms of audio = 1600 samples at 16kHz)
        if segment.samples.len() < 1600 {
            debug!("Skipping short segment {} with {} samples", i, segment.samples.len());
            continue;
        }

        // Skip silent segments (RMS < 0.005 and peak < 0.01) to prevent Whisper silence hallucinations (e.g. "you", "thank you")
        let sum_sq: f32 = segment.samples.iter().map(|&x| x * x).sum();
        let rms = (sum_sq / segment.samples.len() as f32).sqrt();
        let peak = segment.samples.iter().fold(0.0f32, |m, &x| m.max(x.abs()));
        if rms < 0.005 && peak < 0.01 {
            debug!("Skipping silent segment {} with RMS {:.5}, peak {:.5}", i, rms, peak);
            continue;
        }

        // Transcribe this segment
        let (text, conf) = if use_parakeet {
            let engine = parakeet_engine.as_ref().unwrap();
            let text = engine
                .transcribe_audio(segment.samples.clone(), vocabulary.as_deref())
                .await
                .map_err(|e| anyhow!("Parakeet transcription failed on segment {}: {}", i, e))?;
            (text, 0.9f32)
        } else {
            let engine = whisper_engine.as_ref().unwrap();
            let (text, conf, _) = engine
                .transcribe_audio_with_confidence(
                    segment.samples.clone(),
                    language.clone(),
                    vocabulary.as_deref(),
                )
                .await
                .map_err(|e| anyhow!("Whisper transcription failed on segment {}: {}", i, e))?;
            (text, conf)
        };

        // Skip empty transcripts
        let trimmed = text.trim();
        if !trimmed.is_empty() {
            // Filter out known Whisper silence hallucinations if energy is low
            let lower = trimmed.to_lowercase();
            let is_hallucination = (lower == "you" || lower == "you." || lower == "thank you." || lower == "thank you" || lower == "thanks." || lower == "bye." || lower == "bye") && rms < 0.02;
            if is_hallucination {
                warn!("Dropping suspected silence hallucination on segment {}: '{}' (rms={:.5}, conf={:.2})", i + 1, trimmed, rms, conf);
                continue;
            }

            debug!(
                "Segment {}/{}: {:.1}s, conf={:.2}, text='{}'",
                i + 1, processable_count, segment_duration_sec, conf,
                if trimmed.len() > 80 { let mut end = 80; while !trimmed.is_char_boundary(end) { end -= 1; } &trimmed[..end] } else { trimmed }
            );
            all_transcripts.push(AcceptedTurn {
                text,
                start_ms: segment.start_timestamp_ms,
                end_ms: segment.end_timestamp_ms,
                capture_source: *capture_source,
            });
            total_confidence += conf;
        } else {
            debug!("Segment {}/{}: {:.1}s — empty transcription", i + 1, processable_count, segment_duration_sec);
        }
    }

    let transcribed_count = all_transcripts.len();
    let avg_confidence = if transcribed_count > 0 {
        total_confidence / transcribed_count as f32
    } else {
        0.0
    };

    info!(
        "Transcription complete: {} segments transcribed out of {}, avg confidence: {:.2}",
        transcribed_count, processable_count, avg_confidence
    );

    // Check for cancellation
    if RETRANSCRIPTION_CANCELLED.load(Ordering::SeqCst) {
        return Err(anyhow!("Retranscription cancelled"));
    }

    emit_progress(&app, &meeting_id, "saving", 80, "Saving transcripts...");

    let stored_recording_start: DateTimeUtc =
        sqlx::query_scalar("SELECT created_at FROM meetings WHERE id = ?")
            .bind(&meeting_id)
            .fetch_one(pool)
            .await
            .map_err(|e| anyhow!("Failed to load meeting recording start: {}", e))?;
    let recording_started_at = crate::api::recording_started_at_from_folder(&meeting_folder_path)
        .unwrap_or(stored_recording_start.0);

    // Reconstructed timestamps must remain stable across repeated runs.
    let mut segments = create_source_labeled_segments(&all_transcripts, recording_started_at)?;
    let repair_start = (recording_started_at != stored_recording_start.0).then_some(recording_started_at);
    replace_transcripts(pool, &meeting_id, &mut segments, repair_start)
        .await
        .map_err(|e| anyhow!("Failed to replace transcripts: {e}"))?;

    info!(
        "Updated {} transcripts for meeting {} in transaction",
        segments.len(),
        meeting_id
    );

    // Write updated transcripts.json and metadata.json to the meeting folder
    emit_progress(&app, &meeting_id, "saving", 90, "Writing transcript files...");

    if let Err(e) = write_transcripts_json(&folder_path, &segments) {
        warn!("Failed to write transcripts.json: {}", e);
    }

    if let Err(e) = write_retranscription_metadata(
        &folder_path,
        &meeting_id,
        duration_seconds,
        &audio_filename,
        recording_started_at,
    ) {
        warn!("Failed to update metadata.json: {}", e);
    }

    emit_progress(&app, &meeting_id, "complete", 100, "Retranscription complete");

    Ok(RetranscriptionResult {
        meeting_id,
        segments_count: segments.len(),
        duration_seconds,
        language,
    })
}

/// Emit progress event
fn emit_progress<R: Runtime>(
    app: &AppHandle<R>,
    meeting_id: &str,
    stage: &str,
    progress: u32,
    message: &str,
) {
    let _ = app.emit(
        "retranscription-progress",
        RetranscriptionProgress {
            meeting_id: meeting_id.to_string(),
            stage: stage.to_string(),
            progress_percentage: progress,
            message: message.to_string(),
        },
    );
}

/// Get or initialize the Whisper engine, auto-loading the model if needed
/// If `requested_model` is provided, ensures that specific model is loaded
async fn get_or_init_whisper<R: Runtime>(
    app: &AppHandle<R>,
    requested_model: Option<&str>,
) -> Result<Arc<WhisperEngine>> {
    use crate::whisper_engine::commands::WHISPER_ENGINE;

    let engine = {
        let guard = WHISPER_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().cloned()
    };

    match engine {
        Some(e) => {
            // Determine which model to use
            let target_model = match requested_model {
                Some(model) => model.to_string(),
                None => get_configured_whisper_model(app).await?,
            };

            // Check if the correct model is already loaded
            let current_model = e.get_current_model().await;
            let needs_load = match &current_model {
                Some(loaded) => loaded != &target_model,
                None => true,
            };

            if needs_load {
                info!(
                    "Loading Whisper model '{}' (current: {:?})",
                    target_model, current_model
                );

                // Discover available models first (populates the internal cache)
                info!("Discovering available Whisper models...");
                if let Err(discover_err) = e.discover_models().await {
                    warn!("Error during model discovery (continuing anyway): {}", discover_err);
                }

                match e.load_model(&target_model).await {
                    Ok(_) => {
                        info!("Whisper model '{}' loaded successfully", target_model);
                        Ok(e)
                    }
                    Err(load_err) => {
                        error!("Failed to load Whisper model '{}': {}", target_model, load_err);
                        Err(anyhow!("Failed to load Whisper model '{}': {}", target_model, load_err))
                    }
                }
            } else {
                info!("Whisper model '{}' already loaded", target_model);
                Ok(e)
            }
        }
        None => Err(anyhow!("Whisper engine not initialized")),
    }
}

/// Get the configured Whisper model name from the database
async fn get_configured_whisper_model<R: Runtime>(app: &AppHandle<R>) -> Result<String> {
    debug!("Getting configured Whisper model from database...");

    let app_state = app
        .try_state::<AppState>()
        .ok_or_else(|| {
            error!("App state not available");
            anyhow!("App state not available")
        })?;

    debug!("Querying transcript_settings table...");

    // Query the transcript settings from the database - get both provider and model
    let result: Option<(String, String)> = sqlx::query_as(
        "SELECT provider, model FROM transcript_settings WHERE id = '1'"
    )
    .fetch_optional(app_state.db_manager.pool())
    .await
    .map_err(|e| {
        error!("Failed to query transcript config: {}", e);
        anyhow!("Failed to query transcript config: {}", e)
    })?;

    match result {
        Some((provider, model)) => {
            info!("Found transcript config: provider={}, model={}", provider, model);

            // Check if provider is Whisper-based
            if provider == "localWhisper" || provider == "whisper" {
                Ok(model)
            } else {
                error!("Retranscription requires Whisper provider, but configured provider is: {}", provider);
                Err(anyhow!("Retranscription requires Whisper. Current provider '{}' does not support retranscription with language selection.", provider))
            }
        },
        None => {
            // Default to configured Whisper model if no config exists
            warn!("No transcript config found, using default model '{}'", DEFAULT_WHISPER_MODEL);
            Ok(DEFAULT_WHISPER_MODEL.to_string())
        }
    }
}

/// Get or initialize the Parakeet engine, auto-loading the model if needed
async fn get_or_init_parakeet<R: Runtime>(
    app: &AppHandle<R>,
    requested_model: Option<&str>,
) -> Result<Arc<ParakeetEngine>> {
    use crate::parakeet_engine::commands::PARAKEET_ENGINE;

    let engine = {
        let guard = PARAKEET_ENGINE.lock().unwrap_or_else(|e| e.into_inner());
        guard.as_ref().cloned()
    };

    match engine {
        Some(e) => {
            // Determine which model to use
            let target_model = match requested_model {
                Some(model) => model.to_string(),
                None => get_configured_parakeet_model(app).await?,
            };

            // Check if the correct model is already loaded
            let current_model = e.get_current_model().await;
            let needs_load = match &current_model {
                Some(loaded) => loaded != &target_model,
                None => true,
            };

            if needs_load {
                info!(
                    "Loading Parakeet model '{}' (current: {:?})",
                    target_model, current_model
                );

                // Discover available models first
                info!("Discovering available Parakeet models...");
                if let Err(discover_err) = e.discover_models().await {
                    warn!("Error during Parakeet model discovery (continuing anyway): {}", discover_err);
                }

                match e.load_model(&target_model).await {
                    Ok(_) => {
                        info!("Parakeet model '{}' loaded successfully", target_model);
                        Ok(e)
                    }
                    Err(load_err) => {
                        error!("Failed to load Parakeet model '{}': {}", target_model, load_err);
                        Err(anyhow!("Failed to load Parakeet model '{}': {}", target_model, load_err))
                    }
                }
            } else {
                info!("Parakeet model '{}' already loaded", target_model);
                Ok(e)
            }
        }
        None => Err(anyhow!("Parakeet engine not initialized")),
    }
}

/// Get the configured Parakeet model name from the database
async fn get_configured_parakeet_model<R: Runtime>(app: &AppHandle<R>) -> Result<String> {
    debug!("Getting configured Parakeet model from database...");

    let app_state = app
        .try_state::<AppState>()
        .ok_or_else(|| {
            error!("App state not available");
            anyhow!("App state not available")
        })?;

    // Query the transcript settings from the database
    let result: Option<(String, String)> = sqlx::query_as(
        "SELECT provider, model FROM transcript_settings WHERE id = '1'"
    )
    .fetch_optional(app_state.db_manager.pool())
    .await
    .map_err(|e| {
        error!("Failed to query transcript config: {}", e);
        anyhow!("Failed to query transcript config: {}", e)
    })?;

    match result {
        Some((provider, model)) => {
            info!("Found transcript config: provider={}, model={}", provider, model);

            if provider == "parakeet" {
                Ok(model)
            } else {
                // Default to configured Parakeet model
                warn!("Configured provider is not Parakeet, using default model");
                Ok(DEFAULT_PARAKEET_MODEL.to_string())
            }
        },
        None => {
            // Default to configured Parakeet model if no config exists
            warn!("No transcript config found, using default Parakeet model");
            Ok(DEFAULT_PARAKEET_MODEL.to_string())
        }
    }
}

/// Write or update metadata.json for retranscription (preserves existing fields, adds retranscribed_at)
fn write_retranscription_metadata(
    folder: &Path,
    meeting_id: &str,
    duration_seconds: f64,
    audio_filename: &str,
    recording_started_at: DateTime<Utc>,
) -> Result<()> {
    let metadata_path = folder.join("metadata.json");
    let temp_path = folder.join(".metadata.json.tmp");
    let now = chrono::Utc::now().to_rfc3339();

    // Try to read existing metadata and update it
    let json = if metadata_path.exists() {
        let existing = std::fs::read_to_string(&metadata_path)?;
        let mut value: serde_json::Value = serde_json::from_str(&existing)?;
        if let Some(obj) = value.as_object_mut() {
            obj.insert("duration_seconds".to_string(), serde_json::json!(duration_seconds));
            obj.insert("retranscribed_at".to_string(), serde_json::json!(now));
            obj.insert("status".to_string(), serde_json::json!("completed"));
            obj.insert("transcript_file".to_string(), serde_json::json!("transcripts.json"));
            obj.remove("detected_summary_language");
        }
        value
    } else {
        serde_json::json!({
            "version": "1.0",
            "meeting_id": meeting_id,
            // The next pass reads this timestamp to reconstruct absolute
            // transcript times. Do not move an older recording to today.
            "created_at": recording_started_at.to_rfc3339(),
            "completed_at": now,
            "retranscribed_at": now,
            "duration_seconds": duration_seconds,
            "audio_file": audio_filename,
            "transcript_file": "transcripts.json",
            "status": "completed",
            "source": "retranscription"
        })
    };

    let json_string = serde_json::to_string_pretty(&json)?;
    std::fs::write(&temp_path, &json_string)?;
    std::fs::rename(&temp_path, &metadata_path)?;

    info!("Wrote metadata.json to {}", metadata_path.display());
    Ok(())
}

// Tauri commands

/// Response when retranscription is started
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RetranscriptionStarted {
    pub meeting_id: String,
    pub message: String,
}

// Start retranscription (Beta gated using configContext.betaFeatures)
#[tauri::command]
pub async fn start_retranscription_command<R: Runtime>(
    app: AppHandle<R>,
    meeting_id: String,
    meeting_folder_path: String,
    language: Option<String>,
    model: Option<String>,
    provider: Option<String>,
    vocabulary_terms: Option<String>,
    vocabulary_scope: Option<String>,
) -> Result<RetranscriptionStarted, String> {

    // Reserve before returning so duplicate requests and cancellation also see
    // jobs queued behind an offline diarization pass.
    let guard = RetranscriptionGuard::acquire(&meeting_id)?;

    let state = app
        .try_state::<AppState>()
        .ok_or_else(|| "Database not initialized".to_string())?;
    let pool = state.db_manager.pool();
    if let Some(terms) = vocabulary_terms
        .as_deref()
        .filter(|terms| !terms.trim().is_empty())
    {
        match vocabulary_scope.as_deref().unwrap_or("meeting") {
            "meeting" => {
                VocabularyRepository::add_meeting(pool, &meeting_id, terms).await?;
            }
            "global" => {
                VocabularyRepository::add_global(pool, terms).await?;
            }
            _ => return Err("Invalid vocabulary scope".to_string()),
        }
    }
    let vocabulary = VocabularyRepository::get_effective(pool, Some(&meeting_id))
        .await
        .map_err(|error| error.to_string())?;

    // Clone values for the spawned task
    let meeting_id_clone = meeting_id.clone();

    // Spawn the retranscription in a background task
    tauri::async_runtime::spawn(async move {
        let _operation_guard = crate::diarization::operation_guard().await;
        let result = start_retranscription(
            guard,
            app,
            meeting_id_clone,
            meeting_folder_path,
            language,
            model,
            provider,
            vocabulary,
        )
        .await;

        // Errors are already emitted as events in start_retranscription
        // so we just log here for debugging
        if let Err(e) = result {
            error!("Retranscription failed: {}", e);
        }
    });

    Ok(RetranscriptionStarted {
        meeting_id,
        message: "Retranscription started".to_string(),
    })
}

#[tauri::command]
pub async fn cancel_retranscription_command(meeting_id: Option<String>) -> Result<(), String> {
    let owner = RETRANSCRIPTION_MEETING.lock().unwrap();
    if let Some(expected) = meeting_id.as_deref() {
        if owner.as_deref() != Some(expected) {
            return Err("This meeting has no active retranscription".into());
        }
    }
    if !is_retranscription_in_progress() {
        return Err("No retranscription in progress".to_string());
    }
    cancel_retranscription();
    Ok(())
}

#[tauri::command]
pub async fn is_retranscription_in_progress_command(meeting_id: Option<String>) -> bool {
    match meeting_id {
        Some(expected) => RETRANSCRIPTION_MEETING.lock().unwrap().as_deref() == Some(expected.as_str()),
        None => is_retranscription_in_progress(),
    }
}

#[cfg(test)]
mod tests {
    use crate::audio::common::create_transcript_segments;
    use crate::audio::constants::AUDIO_EXTENSIONS;
    #[tokio::test]
    async fn stale_meeting_cancellation_cannot_cancel_another_job() {
        let guard = super::RetranscriptionGuard::acquire("meeting-b").unwrap();
        assert!(super::cancel_retranscription_command(Some("meeting-a".into())).await.is_err());
        assert!(!super::RETRANSCRIPTION_CANCELLED.load(std::sync::atomic::Ordering::SeqCst));
        super::cancel_retranscription_command(Some("meeting-b".into())).await.unwrap();
        assert!(super::RETRANSCRIPTION_CANCELLED.load(std::sync::atomic::Ordering::SeqCst));
        drop(guard);
        assert!(super::RETRANSCRIPTION_MEETING.lock().unwrap().is_none());
        super::RETRANSCRIPTION_CANCELLED.store(false, std::sync::atomic::Ordering::SeqCst);
    }
    use super::*;

    #[test]
    fn retranscription_repairs_duration_and_preserves_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("metadata.json");
        std::fs::write(&path, serde_json::to_vec(&serde_json::json!({
            "meeting_id":"original", "duration_seconds":2.5,
            "audio_file":"voice.m4a", "summary_language":"fr",
            "detected_summary_language":"en", "custom_field":"keep"
        })).unwrap()).unwrap();
        write_retranscription_metadata(dir.path(), "ignored", 5.16, "voice.m4a", test_recording_start()).unwrap();
        let result: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
        assert_eq!(result["duration_seconds"], 5.16);
        assert_eq!(result["meeting_id"], "original");
        assert_eq!(result["summary_language"], "fr");
        assert_eq!(result["custom_field"], "keep");
        assert!(result.get("detected_summary_language").is_none());
    }

    #[tokio::test]
    async fn retranscription_uses_its_own_folder_and_retains_the_original_recording_clock() {
        let first = tempfile::tempdir().unwrap();
        let other = tempfile::tempdir().unwrap();
        for dir in [&first, &other] {
            std::fs::write(dir.path().join("audio.mp4"), b"fixture").unwrap();
        }
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO meetings (id,title,folder_path,created_at,updated_at)
             VALUES ('m','Fixture',?,'2026-08-30T12:00:00Z','2026-08-30T12:00:00Z')",
        )
        .bind(first.path().to_str().unwrap())
        .execute(&pool)
        .await
        .unwrap();
        assert!(recording_for_meeting(&pool, "m", other.path()).await.is_err());
        assert!(recording_for_meeting(&pool, "deleted", first.path()).await.is_err());
        let source = recording_for_meeting(&pool, "m", first.path()).await.unwrap();
        assert_eq!(source.playback().unwrap(), first.path().join("audio.mp4"));
        for _ in 0..2 {
            write_retranscription_metadata(first.path(), "m", 3.0, "audio.mp4", test_recording_start()).unwrap();
            assert_eq!(
                crate::api::recording_started_at_from_folder(first.path().to_str().unwrap()),
                Some(test_recording_start())
            );
        }
        let mut replacement = create_transcript_segments(
            &[("words".into(), 0.0, 1000.0)], test_recording_start(),
        ).unwrap();
        assert!(replace_transcripts(&pool, "deleted", &mut replacement, None).await.is_err());
    }

    fn test_recording_start() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-08-30T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    #[test]
    fn test_create_transcript_segments_empty() {
        let transcripts: Vec<(String, f64, f64)> = vec![];
        let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();
        assert!(segments.is_empty());
    }

    #[test]
    fn test_create_transcript_segments_single() {
        let transcripts = vec![
            ("Hello world".to_string(), 0.0, 1500.0), // 0-1.5 seconds
        ];
        let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();

        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].text, "Hello world");
        assert_eq!(segments[0].audio_start_time, Some(0.0));
        assert_eq!(segments[0].audio_end_time, Some(1.5));
        assert_eq!(segments[0].duration, Some(1.5));
        assert_eq!(segments[0].timestamp, "2026-08-30T12:00:00.000Z");
    }

    #[test]
    fn test_create_transcript_segments_multiple() {
        let transcripts = vec![
            ("First segment".to_string(), 0.0, 2000.0),      // 0-2 seconds
            ("Second segment".to_string(), 3000.0, 5000.0),  // 3-5 seconds
            ("Third segment".to_string(), 6500.0, 8000.0),   // 6.5-8 seconds
        ];
        let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();

        assert_eq!(segments.len(), 3);

        // First segment
        assert_eq!(segments[0].text, "First segment");
        assert_eq!(segments[0].audio_start_time, Some(0.0));
        assert_eq!(segments[0].audio_end_time, Some(2.0));
        assert_eq!(segments[0].duration, Some(2.0));

        // Second segment
        assert_eq!(segments[1].text, "Second segment");
        assert_eq!(segments[1].audio_start_time, Some(3.0));
        assert_eq!(segments[1].audio_end_time, Some(5.0));
        assert_eq!(segments[1].duration, Some(2.0));

        // Third segment
        assert_eq!(segments[2].text, "Third segment");
        assert_eq!(segments[2].audio_start_time, Some(6.5));
        assert_eq!(segments[2].audio_end_time, Some(8.0));
        assert_eq!(segments[2].duration, Some(1.5));
        assert_eq!(segments[2].timestamp, "2026-08-30T12:00:06.500Z");
    }

    #[test]
    fn test_create_transcript_segments_trims_whitespace() {
        let transcripts = vec![
            ("  Hello with spaces  ".to_string(), 0.0, 1000.0),
        ];
        let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();

        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].text, "Hello with spaces");
    }

    #[test]
    fn test_create_transcript_segments_generates_unique_ids() {
        let transcripts = vec![
            ("Segment one".to_string(), 0.0, 1000.0),
            ("Segment two".to_string(), 1000.0, 2000.0),
        ];
        let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();

        assert_eq!(segments.len(), 2);
        assert_ne!(segments[0].id, segments[1].id);
        assert!(segments[0].id.starts_with("transcript-"));
        assert!(segments[1].id.starts_with("transcript-"));
    }

    #[test]
    fn test_cancellation_flag() {
        // Reset flag to known state
        RETRANSCRIPTION_CANCELLED.store(false, Ordering::SeqCst);
        RETRANSCRIPTION_IN_PROGRESS.store(false, Ordering::SeqCst);

        assert!(!is_retranscription_in_progress());

        // Test cancellation
        cancel_retranscription();
        assert!(RETRANSCRIPTION_CANCELLED.load(Ordering::SeqCst));

        // Reset for other tests
        RETRANSCRIPTION_CANCELLED.store(false, Ordering::SeqCst);
    }

    #[test]
    fn test_vad_redemption_time_constant() {
        // Batch processing uses 2000ms to bridge natural pauses in full-file VAD
        assert_eq!(VAD_REDEMPTION_TIME_MS, 2000);
    }

    #[test]
    fn test_find_audio_file_common_candidates() {
        let dir = tempfile::tempdir().unwrap();

        // No audio file → error
        assert!(RecordingAudio::in_folder(dir.path()).is_err());

        // Create audio.mp4 — should be found first
        std::fs::write(dir.path().join("audio.mp4"), b"fake").unwrap();
        let recording = RecordingAudio::in_folder(dir.path()).unwrap();
        assert_eq!(recording.playback().unwrap().file_name().unwrap(), "audio.mp4");
    }

    #[test]
    fn dual_track_sources_preserve_deterministic_speaker_hints() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("mic.mp4"), b"mic").unwrap();
        std::fs::write(dir.path().join("system.mp4"), b"system").unwrap();
        let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());

        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].capture_source, Some(CaptureSource::Mic));
        assert_eq!(sources[1].capture_source, Some(CaptureSource::System));
    }

    #[test]
    fn mixed_source_has_no_speaker_hint() {
        let dir = tempfile::tempdir().unwrap();
        let fallback = dir.path().join("audio.mp4");
        std::fs::write(&fallback, b"mixed").unwrap();
        let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());

        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].capture_source, None);
    }

    #[test]
    fn source_hints_stay_aligned_with_successful_transcripts() {
        let transcripts = vec![
            AcceptedTurn { text: "Hello one two three".into(), start_ms: 14_970.0, end_ms: 18_880.0, capture_source: Some(CaptureSource::Mic) },
            AcceptedTurn { text: "Remote speech".into(), start_ms: 16_770.0, end_ms: 26_980.0, capture_source: Some(CaptureSource::System) },
        ];
        let segments = create_source_labeled_segments(
            &transcripts,
            test_recording_start(),
        )
        .unwrap();

        assert_eq!(segments[0].speaker.as_deref(), Some("You"));
        assert_eq!(segments[1].speaker.as_deref(), Some("Guest"));
        assert_eq!(segments[0].capture_source, Some(CaptureSource::Mic));
        assert_eq!(segments[1].capture_source, Some(CaptureSource::System));
        assert_eq!(segments[0].audio_start_time, Some(14.97));
        assert_eq!(segments[0].timestamp, "2026-08-30T12:00:14.970Z");
    }

    #[test]
    fn a_mixed_replacement_cannot_inherit_an_edit_overlapping_known_track_speech() {
        let legacy = || SpeakerTurn {
            id: "old".into(),
            speaker: Some("Ada".into()),
            capture_source: None,
            speaker_edited: true,
            audio_start_time: Some(0.0),
            audio_end_time: Some(2.0),
        };
        for source in [CaptureSource::System, CaptureSource::Mic] {
            let mut segment = create_transcript_segment(
                "reply", 0.0, 2000.0, test_recording_start(), None,
            ).unwrap();
            let simultaneous = SpeakerTurn {
                id: "other".into(),
                capture_source: Some(source),
                audio_start_time: Some(1.0),
                ..legacy()
            };
            restore_speaker_edit(&mut segment, &[legacy(), simultaneous]);
            assert_eq!(segment.speaker, None);
            assert_eq!(segment.capture_source, None);
            assert!(!segment.speaker_edited);
            restore_speaker_edit(&mut segment, &[legacy()]);
            assert_eq!(segment.speaker.as_deref(), Some("Ada"));
            assert!(segment.speaker_edited);
        }
    }

    #[test]
    fn retranscription_edit_boundaries_use_recording_milliseconds_without_mutating_times() {
        let track = Some(CaptureSource::System);
        for (start, end, expected) in [
            (0.0, 1.2, "Guest"),       // touches only
            (1.2, 1.25, "Guest"),      // exactly 50 ms
            (1.2, 1.299, "Guest"),     // less than half
            (1.2, 1.3, "Ada"),         // exactly half
            (1.3, 1.4, "Ada"),
            (1.2, f64::NAN, "Guest"),
        ] {
            let mut segment = create_transcript_segment(
                "reply", 1200.0, 1400.0, test_recording_start(), track,
            ).unwrap();
            let row = SpeakerTurn {
                id: "old".into(), speaker: Some("Ada".into()), capture_source: track,
                speaker_edited: true, audio_start_time: Some(start), audio_end_time: Some(end),
            };
            restore_speaker_edit(&mut segment, &[row]);
            assert_eq!(segment.speaker.as_deref(), Some(expected));
            assert_eq!(segment.speaker_edited, expected == "Ada");
            assert_eq!((segment.audio_start_time, segment.audio_end_time), (Some(1.2), Some(1.4)));
        }
    }

    #[tokio::test]
    async fn retranscription_transfers_only_unambiguous_edits_on_the_same_capture_source() {
        use crate::database::repositories::meeting::MeetingsRepository;
        use CaptureSource::{Mic, System};
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO meetings (id,title,created_at,updated_at)
                VALUES ('m','Sample','2026-01-01T12:00:00Z','2026-01-01T12:00:01Z');
             INSERT INTO transcripts
                (id,meeting_id,transcript,timestamp,speaker,capture_source,speaker_edited,audio_start_time,audio_end_time)
             VALUES
                ('a','m','a','a','You + Alice',NULL,0,0.0,4.0),
                ('b','m','b','b','Local','mic',1,0.0,4.0),
                ('c','m','c','c','Dana','system',1,0.0,1.0),
                ('d','m','d','d','Dana','system',1,1.0,2.0),
                ('e','m','e','e','You + Alice','system',0,2.0,4.0),
                ('f','m','f','f','Dana','system',1,4.0,5.0),
                ('g','m','g','g','Bob','system',1,5.0,6.0),
                ('h','m','h','h','Speaker 4','system',1,6.0,7.0),
                ('i','m','i','i',NULL,'mic',1,6.0,7.0),
                ('j','m','j','j','Legacy',NULL,0,7.0,8.0),
                ('k','m','k','k','Alice',NULL,1,8.0,9.0),
                ('l','m','l','l','Dana','system',1,9.0,9.4),
                ('n','m','n','n','Dana','system',1,9.0,9.4);",
        ).execute(&pool).await.unwrap();
        sqlx::raw_sql(
            "INSERT INTO people(id,display_name,normalized_name,created_at,updated_at) VALUES
                ('p1','Dana','dana','now','now'), ('p2','Alice','alice','now','now');
             INSERT INTO person_speakers(person_id,meeting_id,speaker_label) VALUES
                ('p1','m','Dana'), ('p2','m','Alice');",
        ).execute(&pool).await.unwrap();
        let accepted = |text: &str, track, start_ms, end_ms| AcceptedTurn {
            text: text.into(), capture_source: track, start_ms, end_ms,
        };
        let input = [
            accepted("Local start", Some(Mic), 0.0, 2000.0),
            accepted("Local split", Some(Mic), 2000.0, 4000.0),
            accepted("Remote 1", Some(System), 0.0, 2000.0),
            accepted("Remote 2", Some(System), 2000.0, 4000.0),
            accepted("Conflicting edits", Some(System), 4000.0, 6000.0),
            accepted("Explicit number", Some(System), 6000.0, 7000.0),
            accepted("Explicit blank", Some(Mic), 6000.0, 7000.0),
            accepted("Mixed", None, 7000.0, 8000.0),
            accepted("Unknown to system", Some(System), 8000.0, 9000.0),
            accepted("Repeated short match", Some(System), 9000.0, 10000.0),
        ];
        let links = || sqlx::query_scalar::<_, String>(
            "SELECT speaker_label FROM person_speakers WHERE meeting_id = 'm' ORDER BY speaker_label",
        ).fetch_all(&pool);
        // A contact-write error must roll back the replacement and retain
        // both original links, even after every new ASR row was inserted.
        sqlx::query("CREATE TRIGGER block_unlink BEFORE DELETE ON person_speakers
                     BEGIN SELECT RAISE(ABORT, 'fixture'); END")
            .execute(&pool).await.unwrap();
        let mut segments = create_source_labeled_segments(&input, test_recording_start()).unwrap();
        assert!(replace_transcripts(&pool, "m", &mut segments, None).await.is_err());
        assert_eq!(links().await.unwrap(), ["Alice", "Dana"]);
        assert_eq!(speaker_turns(&mut *pool.acquire().await.unwrap(), "m").await.unwrap().len(), 13);
        sqlx::query("DROP TRIGGER block_unlink").execute(&pool).await.unwrap();
        for _ in 0..2 {
            let mut segments = create_source_labeled_segments(&input, test_recording_start()).unwrap();
            replace_transcripts(&pool, "m", &mut segments, Some(test_recording_start())).await.unwrap();
            assert_eq!(links().await.unwrap(), ["Dana"]);
            let meeting = MeetingsRepository::get_meeting(&pool, "m").await.unwrap().unwrap();
            let rows = &meeting.transcripts;
            assert_eq!(rows.iter().map(|r| (r.text.as_str(), r.capture_source, r.speaker.as_deref(), r.speaker_edited))
                .collect::<Vec<_>>(), [
                ("Local start", Some(Mic), Some("Local"), true),
                ("Remote 1", Some(System), Some("Dana"), true),
                ("Local split", Some(Mic), Some("Local"), true),
                ("Remote 2", Some(System), Some("Guest"), false),
                ("Conflicting edits", Some(System), Some("Guest"), false),
                ("Explicit number", Some(System), Some("Speaker 4"), true),
                ("Explicit blank", Some(Mic), None, true),
                ("Mixed", None, Some("Legacy"), false),
                ("Unknown to system", Some(System), Some("Guest"), false),
                ("Repeated short match", Some(System), Some("Guest"), false),
            ]);
            for (stored, segment) in rows.iter().zip(&segments) {
                assert_eq!(stored.id, segment.id);
                assert_eq!(stored.timestamp, segment.timestamp);
                assert_eq!(stored.audio_start_time, segment.audio_start_time);
                assert_eq!(stored.audio_end_time, segment.audio_end_time);
            }

            // Abort after DELETE and the first INSERT, including the repair
            // of the meeting timestamp. The original snapshot must survive.
            segments[1].id = segments[0].id.clone();
            let changed = test_recording_start() + chrono::Duration::seconds(60);
            assert!(replace_transcripts(&pool, "m", &mut segments, Some(changed)).await.is_err());
            assert!(replace_transcripts(&pool, "m", &mut [], None).await.is_err());
            let restored = MeetingsRepository::get_meeting(&pool, "m").await.unwrap().unwrap();
            assert_eq!(serde_json::json!(restored), serde_json::json!(meeting));
        }
    }

    #[test]
    fn retained_tracks_are_transcribed_separately() {
        let dir = tempfile::tempdir().unwrap();
        let fallback = dir.path().join("audio.mp4");
        std::fs::write(&fallback, b"mixed").unwrap();
        std::fs::write(dir.path().join("mic.mp4"), b"mic").unwrap();
        std::fs::write(dir.path().join("system.mp4"), b"system").unwrap();

        let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());

        assert_eq!(sources.len(), 2);
        assert_eq!(sources[0].label, "microphone");
        assert_eq!(sources[0].positive_threshold, 0.20);
        assert_eq!(sources[0].negative_threshold, 0.10);
        assert_eq!(sources[1].label, "system audio");
    }

    #[test]
    fn old_recordings_fall_back_to_mixed_audio() {
        let dir = tempfile::tempdir().unwrap();
        let fallback = dir.path().join("audio.mp4");
        std::fs::write(&fallback, b"mixed").unwrap();

        let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());

        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].label, "mixed audio");
        assert_eq!(sources[0].path, fallback);
    }

    #[test]
    fn incomplete_retained_tracks_fall_back_to_mixed_audio() {
        let dir = tempfile::tempdir().unwrap();
        let fallback = dir.path().join("audio.mp4");
        std::fs::write(&fallback, b"mixed").unwrap();
        std::fs::write(dir.path().join("mic.mp4"), b"mic").unwrap();

        let sources = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());

        assert_eq!(sources.len(), 1);
        assert_eq!(sources[0].label, "mixed audio");
        assert_eq!(sources[0].path, fallback);
        assert_eq!(sources[0].capture_source, None);
    }

    #[test]
    fn incomplete_retained_tracks_cannot_replace_both_sides_when_the_mix_is_missing() {
        for name in ["mic.mp4", "system.mp4"] {
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join(name), b"single").unwrap();
            assert!(RecordingAudio::in_folder(dir.path()).is_err());
            std::fs::write(dir.path().join("mic.mp4"), b"mic").unwrap();
            std::fs::write(dir.path().join("system.mp4"), b"system").unwrap();
            let recording = RecordingAudio::in_folder(dir.path()).unwrap();
            assert!(recording.playback().is_none());
            let pair = retranscription_sources(recording);
            assert_eq!(pair.len(), 2);
            assert_eq!(pair[0].capture_source, Some(CaptureSource::Mic));
            assert_eq!(pair[1].capture_source, Some(CaptureSource::System));

            std::fs::write(dir.path().join("metadata.json"), br#"{"source":"import"}"#).unwrap();
            std::fs::write(dir.path().join("audio.wav"), b"import").unwrap();
            let single = retranscription_sources(RecordingAudio::in_folder(dir.path()).unwrap());
            assert_eq!(single.len(), 1);
            assert_eq!(single[0].path, dir.path().join("audio.wav"));
            assert_eq!(single[0].capture_source, None);
        }
    }

    #[test]
    fn test_find_audio_file_non_mp4_extensions() {
        let dir = tempfile::tempdir().unwrap();

        // Create audio.wav (imported as .wav, not .mp4)
        std::fs::write(dir.path().join("audio.wav"), b"fake").unwrap();
        let recording = RecordingAudio::in_folder(dir.path()).unwrap();
        assert_eq!(recording.playback().unwrap().file_name().unwrap(), "audio.wav");
    }

    #[test]
    fn test_find_audio_file_fallback_scan() {
        let dir = tempfile::tempdir().unwrap();

        // Create a file with an audio extension but non-standard name
        std::fs::write(dir.path().join("my_recording.flac"), b"fake").unwrap();
        // Also add a non-audio file that should be ignored
        std::fs::write(dir.path().join("notes.txt"), b"text").unwrap();

        let recording = RecordingAudio::in_folder(dir.path()).unwrap();
        assert_eq!(recording.playback().unwrap().file_name().unwrap(), "my_recording.flac");
    }

    #[test]
    fn test_find_audio_file_priority_order() {
        let dir = tempfile::tempdir().unwrap();

        // Create both audio.m4a and audio.mp4 — mp4 should win (listed first in candidates)
        std::fs::write(dir.path().join("audio.m4a"), b"fake").unwrap();
        std::fs::write(dir.path().join("audio.mp4"), b"fake").unwrap();
        let recording = RecordingAudio::in_folder(dir.path()).unwrap();
        assert_eq!(recording.playback().unwrap().file_name().unwrap(), "audio.mp4");
    }

    #[test]
    fn test_find_audio_file_empty_folder() {
        let dir = tempfile::tempdir().unwrap();
        let result = RecordingAudio::in_folder(dir.path());
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("No audio file found"));
    }

    #[test]
    fn test_find_audio_file_nonexistent_folder() {
        let result = RecordingAudio::in_folder(Path::new("/nonexistent/path/12345"));
        assert!(result.is_err());
    }

    #[test]
    fn test_audio_extensions_constant() {
        // Verify all expected formats are covered
        assert!(AUDIO_EXTENSIONS.contains(&"mp4"));
        assert!(AUDIO_EXTENSIONS.contains(&"m4a"));
        assert!(AUDIO_EXTENSIONS.contains(&"wav"));
        assert!(AUDIO_EXTENSIONS.contains(&"mp3"));
        assert!(AUDIO_EXTENSIONS.contains(&"flac"));
        assert!(AUDIO_EXTENSIONS.contains(&"ogg"));
        assert!(AUDIO_EXTENSIONS.contains(&"aac"));
        // FFmpeg-backed formats
        assert!(AUDIO_EXTENSIONS.contains(&"mkv"));
        assert!(AUDIO_EXTENSIONS.contains(&"webm"));
        assert!(AUDIO_EXTENSIONS.contains(&"wma"));
        // Non-audio formats
        assert!(!AUDIO_EXTENSIONS.contains(&"txt"));
        assert!(!AUDIO_EXTENSIONS.contains(&"pdf"));
    }
}
