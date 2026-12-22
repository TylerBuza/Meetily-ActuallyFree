// Audio file import module - allows importing external audio files as new meetings

use crate::api::TranscriptSegment;
use super::batch::{Batch, Control};
use crate::audio::decoder::{decode_audio_file, decode_checked};
use crate::audio::vad::get_speech_chunks_checked;
use crate::config::{DEFAULT_WHISPER_MODEL, DEFAULT_PARAKEET_MODEL};
use crate::database::repositories::vocabulary::VocabularyRepository;
use crate::state::AppState;
use anyhow::{anyhow, Result};
use chrono::{DateTime, Utc};
use log::{debug, error, info, warn};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};
use tauri::{AppHandle, Emitter, Manager, Runtime};
use tauri_plugin_dialog::DialogExt;
use uuid::Uuid;

use super::audio_processing::create_meeting_folder;
use super::common::{create_transcript_segments, split_segment_at_silence, write_transcripts_json};
use super::constants::AUDIO_EXTENSIONS;
use super::recording_preferences::recordings_folder_for_import;

// One atomic transition per decision: the spawned worker cannot reset an
// immediate cancellation, and cancellation cannot report success during save.
const IDLE: u8 = 0;
const ACTIVE: u8 = 1;
const CANCELLED: u8 = 2;
const SAVING: u8 = 3;
static IMPORT: AtomicU8 = AtomicU8::new(IDLE);

struct ImportGuard;

impl ImportGuard {
    fn acquire() -> Result<Self, String> {
        IMPORT.compare_exchange(IDLE, ACTIVE, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| "Import already in progress")?;
        Ok(ImportGuard)
    }

    fn claim_save() -> Result<()> {
        IMPORT.compare_exchange(ACTIVE, SAVING, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| anyhow!("Import cancelled"))?;
        Ok(())
    }
}

impl Drop for ImportGuard {
    fn drop(&mut self) {
        IMPORT.store(IDLE, Ordering::SeqCst);
    }
}

/// VAD redemption time in milliseconds - bridges natural pauses in speech
/// Batch processing needs longer redemption (2000ms) than the live pipeline
/// because the entire file is processed at once and short redemption fragments
/// speech at every natural sentence/topic pause (500ms-2s)
const VAD_REDEMPTION_TIME_MS: u32 = 2000;

/// Maximum file size: 20GB (prevents OOM and excessive processing time)
const MAX_FILE_SIZE_BYTES: u64 = 20 * 1024 * 1024 * 1024; // 20GB

/// Information about a selected audio file
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AudioFileInfo {
    pub path: String,
    pub filename: String,
    pub duration_seconds: f64,
    pub size_bytes: u64,
    pub format: String,
}

/// Progress update emitted during import
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportProgress {
    pub stage: String, // "copying", "decoding", "vad", "transcribing", "saving"
    pub progress_percentage: u32,
    pub message: String,
}

/// Result of import
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportResult {
    pub meeting_id: String,
    pub title: String,
    pub segments_count: usize,
    pub duration_seconds: f64,
}

/// Error during import
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportError {
    pub error: String,
}

/// Warning emitted during import (non-fatal)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportWarning {
    pub warning: String,
    pub details: Option<String>,
}

/// Response when import is started
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ImportStarted {
    pub message: String,
}

/// Check if import is currently in progress
pub fn is_import_in_progress() -> bool {
    IMPORT.load(Ordering::SeqCst) != IDLE
}

/// A checkpoint can now return early from the decoder, VAD or model worker.
/// Only explicit import cancellation removes this operation's staging copy;
/// yielding to a recording keeps both the copy and the original import alive.
struct PendingCopy<'a>(&'a Path);

impl Drop for PendingCopy<'_> {
    fn drop(&mut self) {
        if cancelled() {
            let _ = std::fs::remove_file(self.0);
            if let Some(parent) = self.0.parent() {
                let _ = std::fs::remove_dir(parent);
            }
        }
    }
}

pub(super) fn cancelled() -> bool {
    IMPORT.load(Ordering::SeqCst) == CANCELLED
}

/// Validate an audio file and return its info using metadata-only approach
/// Falls back to full decode if metadata is unavailable
pub fn validate_audio_file(path: &Path) -> Result<AudioFileInfo> {
    // Check file exists
    if !path.exists() {
        return Err(anyhow!("File does not exist: {}", path.display()));
    }

    // Check extension
    let extension = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();

    if !AUDIO_EXTENSIONS.contains(&extension.as_str()) {
        return Err(anyhow!(
            "Unsupported format: .{}. Supported: {}",
            extension,
            AUDIO_EXTENSIONS.join(", ")
        ));
    }

    // Get file size
    let metadata = std::fs::metadata(path)
        .map_err(|e| anyhow!("Cannot read file: {}", e))?;
    let size_bytes = metadata.len();

    // Check file size limit
    if size_bytes > MAX_FILE_SIZE_BYTES {
        return Err(anyhow!(
            "File too large: {:.2}GB. Maximum supported size is {}GB",
            size_bytes as f64 / (1024.0 * 1024.0 * 1024.0),
            MAX_FILE_SIZE_BYTES / (1024 * 1024 * 1024)
        ));
    }

    // Get filename without extension for title
    let filename = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Imported Audio")
        .to_string();

    // Try fast metadata-only validation first
    let duration_seconds = match extract_duration_from_metadata(path) {
        Ok(duration) => {
            debug!(
                "Got duration from metadata: {:.2}s (fast path)",
                duration
            );
            duration
        }
        Err(e) => {
            // Fallback to full decode if metadata unavailable
            warn!(
                "Metadata extraction failed: {}, falling back to full decode",
                e
            );
            let decoded = decode_audio_file(path)?;
            decoded.duration_seconds
        }
    };

    Ok(AudioFileInfo {
        path: path.to_string_lossy().to_string(),
        filename,
        duration_seconds,
        size_bytes,
        format: extension.to_uppercase(),
    })
}

/// Extract duration from audio file metadata without full decode
/// Returns error if metadata is unavailable, triggering fallback to full decode
fn extract_duration_from_metadata(path: &Path) -> Result<f64> {
    use symphonia::core::formats::FormatOptions;
    use symphonia::core::io::MediaSourceStream;
    use symphonia::core::meta::MetadataOptions;
    use symphonia::core::probe::Hint;

    // Open the file
    let file = std::fs::File::open(path)
        .map_err(|e| anyhow!("Failed to open audio file: {}", e))?;

    let mss = MediaSourceStream::new(Box::new(file), Default::default());

    // Set up format hint based on file extension
    let mut hint = Hint::new();
    if let Some(ext) = path.extension().and_then(|e| e.to_str()) {
        hint.with_extension(ext);
    }

    // Probe the file format (lightweight operation)
    let probed = symphonia::default::get_probe()
        .format(
            &hint,
            mss,
            &FormatOptions::default(),
            &MetadataOptions::default(),
        )
        .map_err(|e| anyhow!("Failed to probe audio format: {}", e))?;

    let format = probed.format;

    // Find the first audio track
    use symphonia::core::codecs::CODEC_TYPE_NULL;
    let track = format
        .tracks()
        .iter()
        .find(|t| t.codec_params.codec != CODEC_TYPE_NULL)
        .ok_or_else(|| anyhow!("No audio track found in file"))?;

    // Extract duration from metadata
    let sample_rate = track
        .codec_params
        .sample_rate
        .ok_or_else(|| anyhow!("Unknown sample rate"))?;

    let n_frames = track
        .codec_params
        .n_frames
        .ok_or_else(|| anyhow!("Frame count not available in metadata"))?;

    let duration_seconds = n_frames as f64 / sample_rate as f64;

    debug!(
        "Extracted metadata: {}Hz, {} frames, {:.2}s",
        sample_rate, n_frames, duration_seconds
    );

    Ok(duration_seconds)
}

async fn start_import<R: Runtime>(
    _guard: ImportGuard,
    app: AppHandle<R>,
    source_path: String,
    title: String,
    language: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<ImportResult> {
    let result = run_import(
        app.clone(),
        source_path,
        title,
        language,
        model,
        provider,
    )
    .await;

    match &result {
        Ok(res) => {
            let _ = app.emit(
                "import-complete",
                serde_json::json!({
                    "meeting_id": res.meeting_id,
                    "title": res.title,
                    "segments_count": res.segments_count,
                    "duration_seconds": res.duration_seconds
                }),
            );
        }
        // The successful cancel command is its own acknowledgement.
        Err(_) if cancelled() => {}
        Err(e) => {
            let _ = app.emit(
                "import-error",
                ImportError {
                    error: e.to_string(),
                },
            );
        }
    }

    result
}

fn copy_import_source(
    base_folder: PathBuf,
    title: &str,
    source: &Path,
    on_copy: impl FnOnce(),
) -> Result<(PathBuf, String)> {
    let meeting_folder = create_meeting_folder(&base_folder, title, false).map_err(|error| {
        anyhow!(
            "Could not create an import folder in '{}': {error}. \
             Check write access or choose another folder in Settings > General.",
            base_folder.display()
        )
    })?;
    on_copy();
    let extension = source.extension().and_then(|e| e.to_str()).unwrap_or("mp4");
    let dest_filename = format!("audio.{extension}");
    let dest_path = meeting_folder.join(&dest_filename);
    std::fs::copy(source, &dest_path).map_err(|error| {
        // A cancelled or failed copy never reaches the later PendingCopy guard.
        let _ = std::fs::remove_file(&dest_path);
        let _ = std::fs::remove_dir(&meeting_folder);
        anyhow!(
            "Could not copy the selected file to '{}': {error}. \
             Check file access and available disk space.",
            dest_path.display()
        )
    })?;
    Ok((meeting_folder, dest_filename))
}

/// Internal function to run import
async fn run_import<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
    title: String,
    language: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<ImportResult> {
    let source = PathBuf::from(&source_path);
    let title_is_manual = is_import_title_manual(&title, &source);

    // Validate source file
    if !source.exists() {
        return Err(anyhow!("Source file not found: {}", source.display()));
    }

    info!(
        "Starting import for '{}' from {} with language {:?}, model {:?}, provider {:?}",
        title, source_path, language, model, provider
    );

    if provider.as_deref() == Some("cohere-local") {
        return Err(anyhow!("Cohere Transcribe 2 is only available for Post-Call/Retranscription, not audio import"));
    }
    // Both local engines use the saved glossary: Whisper as an initial prompt,
    // Parakeet as token-level contextual biasing.
    let use_parakeet = provider.as_deref() == Some("parakeet");
    let state = app
        .try_state::<AppState>()
        .ok_or_else(|| anyhow!("Database not initialized"))?;
    let vocabulary = VocabularyRepository::get_effective(state.db_manager.pool(), None).await?;

    // Keep the original import and its destination while live capture owns ASR.
    if super::retranscription::QUEUE.recording() {
        emit_progress(&app, "waiting", 0, "Waiting for recording to finish…");
    }
    Control::Import.ready().await?;
    emit_progress(&app, "copying", 5, "Creating meeting folder...");

    // Resolve once per import. Opening a configured network folder can block just like the copy.
    let app_for_copy = app.clone();
    let copy_title = title.clone();
    let (meeting_folder, dest_filename) = tokio::task::spawn_blocking(move || {
        let base_folder = recordings_folder_for_import(&app_for_copy)?;
        copy_import_source(base_folder, &copy_title, &source, || {
            emit_progress(&app_for_copy, "copying", 10, "Copying audio file...");
        })
    })
    .await
    .map_err(|e| anyhow!("Copy task join error: {}", e))??;
    let dest_path = meeting_folder.join(&dest_filename);
    let _copy = PendingCopy(&dest_path);
    info!("Copied audio to: {}", dest_path.display());

    Control::Import.ready().await?;

    emit_progress(&app, "decoding", 15, "Decoding audio file...");

    // Decode the audio file with progress updates
    let app_for_decode = app.clone();
    let decode_progress = Box::new(move |progress: u32, msg: &str| {
        // Map decode progress: 15% + (progress * 0.05) to go from 15% to 20%
        let overall_progress = 15 + ((progress as f32 * 0.05) as u32);
        emit_progress(&app_for_decode, "decoding", overall_progress, msg);
    });

    let path_for_decode = dest_path.clone();
    let decoded = tokio::task::spawn_blocking(move || {
        decode_checked(&path_for_decode, Some(decode_progress), Some(&|| Control::Import.blocking_checkpoint()), false)
    })
    .await
    .map_err(|e| anyhow!("Decode task join error: {}", e))??;
    let duration_seconds = decoded.duration_seconds;

    info!(
        "Decoded audio: {:.2}s, {}Hz, {} channels",
        duration_seconds, decoded.sample_rate, decoded.channels
    );

    emit_progress(&app, "resampling", 20, "Converting audio format...");

    Control::Import.ready().await?;

    // Convert to 16kHz mono format with progress updates
    let app_for_resample = app.clone();
    let resample_progress = Box::new(move |progress: u32, msg: &str| {
        // Map resample progress: 20% + (progress * 0.05) to go from 20% to 25%
        let overall_progress = 20 + ((progress as f32 * 0.05) as u32);
        emit_progress(&app_for_resample, "resampling", overall_progress, msg);
    });

    let audio_samples = tokio::task::spawn_blocking(move || {
        decoded.convert(Some(resample_progress), Some(&|| Control::Import.blocking_checkpoint()))
    })
    .await
    .map_err(|e| anyhow!("Resample task join error: {}", e))??;
    info!(
        "Converted to 16kHz mono format: {} samples",
        audio_samples.len()
    );

    emit_progress(&app, "vad", 25, "Detecting speech segments...");

    Control::Import.ready().await?;

    // Use VAD to find speech segments
    let app_for_vad = app.clone();

    let speech_segments = tokio::task::spawn_blocking(move || {
        get_speech_chunks_checked(
            &audio_samples,
            VAD_REDEMPTION_TIME_MS,
            0.50,
            0.35,
            |vad_progress, segments_found| {
                let overall_progress = 25 + (vad_progress as f32 * 0.05) as u32;
                emit_progress(
                    &app_for_vad,
                    "vad",
                    overall_progress,
                    &format!(
                        "Detecting speech segments... {}% ({} found)",
                        vad_progress, segments_found
                    ),
                );
                !cancelled()
            },
            || Control::Import.blocking_checkpoint(),
        )
    })
    .await
    .map_err(|e| anyhow!("VAD task panicked: {}", e))?
    .map_err(|e| anyhow!("VAD processing failed: {}", e))?;

    let total_segments = speech_segments.len();
    info!("VAD detected {} speech segments (redemption_time={}ms)", total_segments, VAD_REDEMPTION_TIME_MS);

    // Diagnostic: log segment duration distribution
    if !speech_segments.is_empty() {
        let durations_ms: Vec<f64> = speech_segments.iter()
            .map(|s| s.end_timestamp_ms - s.start_timestamp_ms)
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
        for (i, seg) in speech_segments.iter().take(10).enumerate() {
            let dur = seg.end_timestamp_ms - seg.start_timestamp_ms;
            debug!("  Segment {}: {:.0}ms-{:.0}ms ({:.0}ms, {} samples)",
                i, seg.start_timestamp_ms, seg.end_timestamp_ms, dur, seg.samples.len());
        }
        if total_segments > 10 {
            debug!("  ... and {} more segments", total_segments - 10);
        }
    }

    if total_segments == 0 {
        warn!("No speech detected in audio");

        // Emit warning to frontend
        let _ = app.emit(
            "import-warning",
            ImportWarning {
                warning: "No speech detected in audio file".to_string(),
                details: Some(
                    "The file was imported successfully, but VAD did not detect any speech. \
                     The meeting was created but contains no transcripts.".to_string()
                ),
            },
        );
        // Still create the meeting, just with no transcripts
    }

    Control::Import.ready().await?;

    emit_progress(&app, "transcribing", 30, "Loading transcription engine...");

    // Resolve once: after a live interruption reload the same import model.
    let model = match model {
        Some(model) => model,
        None if total_segments == 0 => String::new(),
        None => get_configured_model(&app, if use_parakeet { "parakeet" } else { "whisper" }).await?,
    };
    let mut batch = Batch::new(Control::Import, use_parakeet, model);

    // Split very long segments at silence boundaries for better transcription quality.
    // Hard cuts at arbitrary sample positions lose words at boundaries. Instead, scan
    // for the lowest-energy window near the target split point and cut there.
    const MAX_SEGMENT_SAMPLES: usize = 25 * 16000; // 25 seconds at 16kHz

    let mut processable_segments: Vec<crate::audio::vad::SpeechSegment> = Vec::new();
    for segment in speech_segments {
        Control::Import.ready().await?;
        if segment.samples.len() > MAX_SEGMENT_SAMPLES {
            debug!(
                "Splitting large segment ({:.0}ms, {} samples) at silence boundaries",
                segment.end_timestamp_ms - segment.start_timestamp_ms,
                segment.samples.len()
            );

            let sub_segments = tokio::task::spawn_blocking(move || {
                split_segment_at_silence(&segment, MAX_SEGMENT_SAMPLES, || Control::Import.blocking_checkpoint())
            }).await??;
            debug!("Split into {} sub-segments", sub_segments.len());
            processable_segments.extend(sub_segments);
        } else {
            processable_segments.push(segment);
        }
    }

    let processable_count = processable_segments.len();
    info!("Processing {} segments (after splitting)", processable_count);

    // Process each speech segment
    let mut all_transcripts: Vec<(String, f64, f64)> = Vec::new();
    let mut total_confidence = 0.0f32;

    for (i, segment) in processable_segments.into_iter().enumerate() {
        let progress = 30 + ((i as f32 / processable_count.max(1) as f32) * 50.0) as u32;
        if Control::Import.interrupted() {
            batch.release().await;
            if super::retranscription::QUEUE.recording() {
                emit_progress(&app, "waiting", progress, "Waiting for recording to finish…");
            }
            Control::Import.ready().await?;
        }

        let segment_duration_sec = (segment.end_timestamp_ms - segment.start_timestamp_ms) / 1000.0;
        emit_progress(
            &app,
            "transcribing",
            progress,
            &format!(
                "Transcribing segment {} of {} ({:.1}s)...",
                i + 1,
                processable_count,
                segment_duration_sec
            ),
        );

        // Skip very short segments
        if segment.samples.len() < 1600 {
            debug!(
                "Skipping short segment {} with {} samples",
                i,
                segment.samples.len()
            );
            continue;
        }

        // Transcribe
        let result = batch.transcribe(segment.samples, language.clone(), vocabulary.as_deref())
            .await.map_err(|e| anyhow!("Transcription failed on segment {}: {}", i + 1, e))?;
        let text = result.text;
        let conf = result.confidence.unwrap_or(0.0);

        let trimmed = text.trim();
        if !trimmed.is_empty() {
            debug!(
                "Segment {}/{}: {:.1}s, conf={:.2}, text='{}'",
                i + 1, processable_count, segment_duration_sec, conf,
                if trimmed.len() > 80 { let mut end = 80; while !trimmed.is_char_boundary(end) { end -= 1; } &trimmed[..end] } else { trimmed }
            );
            all_transcripts.push((text, segment.start_timestamp_ms, segment.end_timestamp_ms));
            total_confidence += conf;
        } else {
            debug!("Segment {}/{}: {:.1}s — empty transcription", i + 1, processable_count, segment_duration_sec);
        }
    }

    batch.release().await;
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

    // The last inference may have raced live Start. Leave its results in
    // memory until Stop and let cancellation win up to the save boundary.
    Control::Import.ready().await?;
    let _publication = super::retranscription::PUBLICATION.lock().await;
    anyhow::ensure!(!super::retranscription::QUEUE.closed(), "Meetily is quitting.");
    ImportGuard::claim_save()?;

    emit_progress(&app, "saving", 85, "Creating meeting...");

    // Create transcript segments
    let recording_started_at = Utc::now();
    let segments = create_transcript_segments(&all_transcripts, recording_started_at)?;

    // Save to database
    let app_state = app
        .try_state::<AppState>()
        .ok_or_else(|| anyhow!("App state not available"))?;

    let meeting_id = create_meeting_with_transcripts(
        app_state.db_manager.pool(),
        &title,
        &segments,
        meeting_folder.to_string_lossy().to_string(),
        recording_started_at,
        title_is_manual,
    )
    .await?;

    // Write transcripts.json and metadata.json to the meeting folder
    emit_progress(&app, "saving", 90, "Writing transcript files...");

    if let Err(e) = write_transcripts_json(&meeting_folder, &segments) {
        warn!("Failed to write transcripts.json: {}", e);
    }

    if let Err(e) = write_import_metadata(
        &meeting_folder,
        &meeting_id,
        &title,
        duration_seconds,
        &dest_filename,
        "import",
        recording_started_at,
    ) {
        warn!("Failed to write metadata.json: {}", e);
    }

    emit_progress(&app, "complete", 100, "Import complete");

    Ok(ImportResult {
        meeting_id,
        title,
        segments_count: segments.len(),
        duration_seconds,
    })
}

/// Emit progress event
fn emit_progress<R: Runtime>(app: &AppHandle<R>, stage: &str, progress: u32, message: &str) {
    let _ = app.emit(
        "import-progress",
        ImportProgress {
            stage: stage.to_string(),
            progress_percentage: progress,
            message: message.to_string(),
        },
    );
}


/// Create a new meeting with transcripts in the database
async fn create_meeting_with_transcripts(
    pool: &sqlx::SqlitePool,
    title: &str,
    segments: &[TranscriptSegment],
    folder_path: String,
    recording_started_at: DateTime<Utc>,
    title_is_manual: bool,
) -> Result<String> {
    let meeting_id = format!("meeting-{}", Uuid::new_v4());
    let now = chrono::Utc::now();

    // Start transaction
    let mut conn = pool.acquire().await.map_err(|e| anyhow!("DB error: {}", e))?;
    let mut tx = sqlx::Connection::begin(&mut *conn)
        .await
        .map_err(|e| anyhow!("Failed to start transaction: {}", e))?;

    // Insert meeting
    sqlx::query(
        "INSERT INTO meetings
         (id, title, created_at, updated_at, folder_path, title_is_manual)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&meeting_id)
    .bind(title)
    .bind(recording_started_at)
    .bind(now)
    .bind(&folder_path)
    .bind(title_is_manual)
    .execute(&mut *tx)
    .await
    .map_err(|e| anyhow!("Failed to create meeting: {}", e))?;

    // Insert transcripts
    for segment in segments {
        crate::database::repositories::transcript::insert_segment(
            &mut tx, &meeting_id, &segment.id, &segment.timestamp, segment,
        )
        .await
        .map_err(|e| anyhow!("Failed to insert transcript: {}", e))?;
    }

    tx.commit()
        .await
        .map_err(|e| anyhow!("Failed to commit transaction: {}", e))?;

    info!(
        "Created meeting '{}' with {} transcripts",
        meeting_id,
        segments.len()
    );

    Ok(meeting_id)
}

fn is_import_title_manual(title: &str, source: &Path) -> bool {
    source
        .file_name()
        .and_then(|name| name.to_str())
        .map(|filename| title.trim() != filename)
        .unwrap_or(true)
}

/// Get the configured model from database
pub(super) async fn get_configured_model<R: Runtime>(app: &AppHandle<R>, provider_type: &str) -> Result<String> {
    let app_state = app
        .try_state::<AppState>()
        .ok_or_else(|| anyhow!("App state not available"))?;

    let result: Option<(String, String)> = sqlx::query_as(
        "SELECT provider, model FROM transcript_settings WHERE id = '1'",
    )
    .fetch_optional(app_state.db_manager.pool())
    .await
    .map_err(|e| anyhow!("Failed to query config: {}", e))?;

    match result {
        Some((provider, model)) => {
            if (provider_type == "whisper" && (provider == "localWhisper" || provider == "whisper"))
                || (provider_type == "parakeet" && provider == "parakeet")
            {
                Ok(model)
            } else {
                // Return default model for the requested type
                Ok(if provider_type == "parakeet" {
                    DEFAULT_PARAKEET_MODEL.to_string()
                } else {
                    DEFAULT_WHISPER_MODEL.to_string()
                })
            }
        }
        None => Ok(if provider_type == "parakeet" {
            DEFAULT_PARAKEET_MODEL.to_string()
        } else {
            DEFAULT_WHISPER_MODEL.to_string()
        }),
    }
}

/// Write metadata.json to a meeting folder (atomic write with temp file)
fn write_import_metadata(
    folder: &Path,
    meeting_id: &str,
    title: &str,
    duration_seconds: f64,
    audio_filename: &str,
    source: &str,
    recording_started_at: DateTime<Utc>,
) -> Result<()> {
    let metadata_path = folder.join("metadata.json");
    let temp_path = folder.join(".metadata.json.tmp");
    let now = chrono::Utc::now().to_rfc3339();

    let json = serde_json::json!({
        "version": "1.0",
        "meeting_id": meeting_id,
        "meeting_name": title,
        "created_at": recording_started_at.to_rfc3339(),
        "completed_at": now,
        "duration_seconds": duration_seconds,
        "audio_file": audio_filename,
        "transcript_file": "transcripts.json",
        "status": "completed",
        "source": source
    });

    let json_string = serde_json::to_string_pretty(&json)?;
    std::fs::write(&temp_path, &json_string)?;
    std::fs::rename(&temp_path, &metadata_path)?;

    info!("Wrote metadata.json to {}", metadata_path.display());
    Ok(())
}

// ============================================================================
// Tauri Commands
// ============================================================================

/// Select an audio file and validate it
#[tauri::command]
pub async fn select_and_validate_audio_command<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Option<AudioFileInfo>, String> {
    info!("Opening file dialog for audio import");

    // Use spawn_blocking to avoid blocking async runtime
    let app_clone = app.clone();
    let file_path = tokio::task::spawn_blocking(move || {
        app_clone
            .dialog()
            .file()
            .add_filter("Audio Files", &AUDIO_EXTENSIONS.iter().map(|s| *s).collect::<Vec<_>>())
            .blocking_pick_file()
    })
    .await
    .map_err(|e| format!("File dialog task failed: {}", e))?;

    match file_path {
        Some(path) => {
            let path_str = path.to_string();
            info!("User selected: {}", path_str);

            match validate_audio_file(Path::new(&path_str)) {
                Ok(info) => Ok(Some(info)),
                Err(e) => {
                    error!("Validation failed: {}", e);
                    Err(e.to_string())
                }
            }
        }
        None => {
            info!("User cancelled file selection");
            Ok(None)
        }
    }
}

/// Validate an audio file from a given path (for drag-drop)
#[tauri::command]
pub async fn validate_audio_file_command(path: String) -> Result<AudioFileInfo, String> {
    info!("Validating audio file: {}", path);
    validate_audio_file(Path::new(&path)).map_err(|e| e.to_string())
}

/// Start importing an audio file (Beta gated using configContext.betaFeatures)
#[tauri::command]
pub async fn start_import_audio_command<R: Runtime>(
    app: AppHandle<R>,
    source_path: String,
    title: String,
    language: Option<String>,
    model: Option<String>,
    provider: Option<String>,
) -> Result<ImportStarted, String> {
    // Claim the import before acknowledging it. A queued or parked import
    // still owns its chosen model file even when it holds no engine lease.
    let _admission = super::retranscription::PUBLICATION.lock().await;
    let guard = ImportGuard::acquire()?;

    // Spawn import in background
    tauri::async_runtime::spawn(async move {
        let result = start_import(guard, app, source_path, title, language, model, provider).await;

        if let Err(e) = result {
            error!("Import failed: {}", e);
        }
    });

    Ok(ImportStarted {
        message: "Import started".to_string(),
    })
}

/// Cancel ongoing import
#[tauri::command]
pub async fn cancel_import_command() -> Result<(), String> {
    match IMPORT.compare_exchange(ACTIVE, CANCELLED, Ordering::SeqCst, Ordering::SeqCst) {
        Ok(_) | Err(CANCELLED) => super::retranscription::QUEUE.wake_waiters(),
        Err(SAVING) => return Err("The import is already saving. Wait for it to finish.".into()),
        Err(_) => return Err("No import in progress".into()),
    }
    Ok(())
}

/// Check if import is in progress
#[tauri::command]
pub async fn is_import_in_progress_command() -> bool {
    is_import_in_progress()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_recording_start() -> DateTime<Utc> {
        DateTime::parse_from_rfc3339("2026-08-30T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc)
    }

    #[test]
    fn test_audio_extensions() {
        assert!(AUDIO_EXTENSIONS.contains(&"mp4"));
        assert!(AUDIO_EXTENSIONS.contains(&"wav"));
        assert!(AUDIO_EXTENSIONS.contains(&"mp3"));
        assert!(!AUDIO_EXTENSIONS.contains(&"txt"));
    }

    #[test]
    fn imported_filename_is_automatic_until_edited() {
        let source = Path::new("recording.mp4");
        assert!(!is_import_title_manual("recording.mp4", source));
        assert!(is_import_title_manual("Customer Interview", source));
    }

    #[tokio::test]
    async fn import_persists_no_capture_source_even_for_speaker_like_words() {
        use crate::database::repositories::meeting::MeetingsRepository;
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&pool).await.unwrap();
        let dir = tempfile::tempdir().unwrap();
        let segments = create_transcript_segments(
            &[("You".to_string(), 1_125.0, 2_000.0), ("Speaker 1".into(), 2_000.0, 3_000.0)],
            test_recording_start(),
        ).unwrap();
        let id = create_meeting_with_transcripts(
            &pool, "mic.mp4", &segments, dir.path().to_string_lossy().into_owned(),
            test_recording_start(), false,
        ).await.unwrap();
        let rows = MeetingsRepository::get_meeting(&pool, &id).await.unwrap().unwrap().transcripts;
        assert_eq!(rows.len(), 2);
        for (stored, original) in rows.iter().zip(&segments) {
            assert_eq!(stored.id, original.id);
            assert_eq!(stored.text, original.text);
            assert_eq!(stored.audio_start_time, original.audio_start_time);
            assert_eq!(stored.capture_source, None);
            assert_eq!(stored.speaker, None);
            assert!(!stored.speaker_edited);
        }
    }

    #[test]
    fn import_folder_copies_audio_and_video_into_distinct_meetings() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("会議 & café").join("Meeting recordings");
        let mut folders = Vec::new();
        for ext in ["WAV", "mp4", "mkv", "webm"] {
            let source = dir.path().join(format!("Original résumé.{ext}"));
            std::fs::write(&source, ext).unwrap();
            let (folder, name) =
                copy_import_source(root.clone(), "Review / 1", &source, || {}).unwrap();
            assert_eq!(folder.parent(), Some(root.as_path()));
            assert!(!folders.contains(&folder));
            assert!(!folder.join(".checkpoints").exists());
            assert_eq!(name, format!("audio.{ext}"));
            assert_eq!(std::fs::read_to_string(folder.join(name)).unwrap(), ext);
            assert_eq!(std::fs::read_to_string(source).unwrap(), ext);
            folders.push(folder);
        }
    }

    #[test]
    fn import_folder_reports_a_blocked_destination_before_copying() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("Original.wav");
        let root = dir.path().join("Blocked 会議");
        std::fs::write(&source, "original").unwrap();
        std::fs::write(&root, "existing").unwrap();
        let error = copy_import_source(root.clone(), "Review", &source, || panic!("copy started"))
            .unwrap_err()
            .to_string();
        assert!(error.contains(root.to_str().unwrap()), "{error}");
        assert!(error.contains("Settings"), "{error}");
        assert_eq!(std::fs::read_to_string(root).unwrap(), "existing");
        assert_eq!(std::fs::read_to_string(source).unwrap(), "original");
    }

    #[test]
    fn import_folder_reports_the_media_path_on_copy_failure() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("Original.webm");
        let root = dir.path().join("Custom recordings");
        std::fs::write(&source, "original").unwrap();
        let error = copy_import_source(root.clone(), "Review", &source, || {
            let mut entries = std::fs::read_dir(&root).unwrap();
            let folder = entries.next().unwrap().unwrap().path();
            std::fs::create_dir(folder.join("audio.webm")).unwrap();
        })
        .unwrap_err()
        .to_string();
        assert!(error.contains(root.to_str().unwrap()), "{error}");
        assert!(error.contains("audio.webm"), "{error}");
        assert_eq!(std::fs::read_to_string(source).unwrap(), "original");
    }

    #[test]
    fn test_create_transcript_segments_empty() {
        let transcripts: Vec<(String, f64, f64)> = vec![];
        let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();
        assert!(segments.is_empty());
    }

    #[test]
    fn test_create_transcript_segments_single() {
        let transcripts = vec![("Hello world".to_string(), 0.0, 1500.0)];
        let segments = create_transcript_segments(&transcripts, test_recording_start()).unwrap();

        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].text, "Hello world");
        assert_eq!(segments[0].audio_start_time, Some(0.0));
        assert_eq!(segments[0].audio_end_time, Some(1.5));
        assert_eq!(segments[0].timestamp, "2026-08-30T12:00:00.000Z");
    }

    #[tokio::test]
    async fn test_cancellation_flag() {
        let _test = super::super::retranscription::LIVE_TEST.lock().await;
        assert!(!is_import_in_progress());
        let guard = ImportGuard::acquire().unwrap();
        assert!(ImportGuard::acquire().is_err());
        cancel_import_command().await.unwrap();
        assert!(cancelled());
        assert!(Control::Import.ready().await.is_err());
        assert!(ImportGuard::claim_save().is_err());
        drop(guard);
        let _next = ImportGuard::acquire().unwrap();
        assert!(!cancelled());
        ImportGuard::claim_save().unwrap();
        assert!(cancel_import_command().await.is_err());
        assert!(!cancelled());
    }

    #[tokio::test]
    async fn retranscription_queue_live_priority_does_not_cancel_a_waiting_import() {
        use super::super::retranscription::{LIVE_TEST, QUEUE};
        let _test = LIVE_TEST.lock().await;
        let _guard = ImportGuard::acquire().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("original.wav");
        let folder = dir.path().join("meeting");
        std::fs::create_dir(&folder).unwrap();
        let dest = folder.join("audio.wav");
        std::fs::write(&source, b"fixture").unwrap();
        std::fs::copy(&source, &dest).unwrap();
        let copy = PendingCopy(&dest);
        let live = QUEUE.reserve_recording();
        let wait = Control::Import.ready();
        tokio::pin!(wait);
        tokio::select! {
            biased;
            _ = &mut wait => panic!("import should wait for Stop"),
            _ = std::future::ready(()) => {}
        }
        drop(live);
        wait.await.unwrap();
        assert!(dest.exists() && !cancelled());
        assert!(super::super::common::try_model_removal().is_err());
        let _live = QUEUE.reserve_recording();
        let wait = Control::Import.ready();
        tokio::pin!(wait);
        tokio::select! {
            biased;
            _ = &mut wait => panic!("import should wait for Stop"),
            _ = std::future::ready(()) => {}
        }
        cancel_import_command().await.unwrap();
        assert!(tokio::time::timeout(std::time::Duration::from_secs(1), wait).await.unwrap().is_err());
        drop(copy);
        assert!(source.exists() && !dest.exists());
        assert!(QUEUE.recording());
    }

    #[test]
    fn test_extract_duration_from_metadata_wav() {
        // Test with sample WAV file if available
        let test_path = Path::new("../../backend/whisper.cpp/samples/jfk.wav");
        if test_path.exists() {
            let result = extract_duration_from_metadata(test_path);
            // Should succeed and return a reasonable duration
            assert!(result.is_ok());
            let duration = result.unwrap();
            assert!(duration > 0.0 && duration < 60.0, "Duration {} seems unreasonable", duration);
        }
    }

    #[test]
    fn test_extract_duration_from_metadata_mp3() {
        // Test with sample MP3 file if available
        let test_path = Path::new("../../backend/whisper.cpp/samples/jfk.mp3");
        if test_path.exists() {
            let result = extract_duration_from_metadata(test_path);
            // MP3 files may not have n_frames metadata, so fallback is expected
            // We just verify it doesn't panic
            let _ = result;
        }
    }

    #[test]
    fn test_validate_audio_file_with_metadata() {
        // Test validation with actual audio file
        let test_path = Path::new("../../backend/whisper.cpp/samples/jfk.wav");
        if test_path.exists() {
            let result = validate_audio_file(test_path);
            assert!(result.is_ok());
            let info = result.unwrap();
            assert_eq!(info.format, "WAV");
            assert!(info.duration_seconds > 0.0);
            assert!(info.size_bytes > 0);
        }
    }

    #[test]
    fn test_validate_audio_file_nonexistent() {
        let result = validate_audio_file(Path::new("/nonexistent/file.mp4"));
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("does not exist"));
    }

    #[test]
    fn test_validate_audio_file_wrong_extension() {
        // Create a temporary file with wrong extension
        let temp_dir = std::env::temp_dir();
        let temp_file = temp_dir.join("test_audio.txt");
        let _ = std::fs::write(&temp_file, b"dummy content");

        let result = validate_audio_file(&temp_file);
        assert!(result.is_err());
        assert!(result.unwrap_err().to_string().contains("Unsupported format"));

        // Cleanup
        let _ = std::fs::remove_file(temp_file);
    }

    #[test]
    fn test_split_segment_at_silence_short_segment() {
        // Segment shorter than max — returned as-is
        let segment = crate::audio::vad::SpeechSegment {
            samples: vec![0.1; 16000], // 1 second
            start_timestamp_ms: 0.0,
            end_timestamp_ms: 1000.0,
            confidence: 0.9,
        };
        let result = split_segment_at_silence(&segment, 25 * 16000, || Ok(())).unwrap();
        assert_eq!(result.len(), 1);
        assert_eq!(result[0].samples.len(), 16000);
    }

    #[test]
    fn test_split_segment_at_silence_splits_long_segment() {
        // 60-second segment of low-level noise with a silent gap at ~25s
        let mut samples = vec![0.01f32; 60 * 16000];
        // Insert silence at 25 seconds (sample 400000)
        for i in (25 * 16000)..(25 * 16000 + 3200) {
            samples[i] = 0.0;
        }
        let segment = crate::audio::vad::SpeechSegment {
            samples,
            start_timestamp_ms: 0.0,
            end_timestamp_ms: 60_000.0,
            confidence: 0.9,
        };

        let result = split_segment_at_silence(&segment, 25 * 16000, || Ok(())).unwrap();
        assert!(result.len() >= 2, "Should split into at least 2 segments, got {}", result.len());

        // All sub-segments should have samples
        for (i, seg) in result.iter().enumerate() {
            assert!(!seg.samples.is_empty(), "Segment {} is empty", i);
            assert!(
                seg.start_timestamp_ms < seg.end_timestamp_ms,
                "Segment {} has invalid timestamps: {} >= {}",
                i, seg.start_timestamp_ms, seg.end_timestamp_ms
            );
        }
    }

    #[test]
    fn test_split_segment_at_silence_no_silence_uses_overlap() {
        // Continuous speech (constant energy) — should still split with overlap
        let segment = crate::audio::vad::SpeechSegment {
            samples: vec![0.5f32; 60 * 16000], // 60 seconds of "speech"
            start_timestamp_ms: 0.0,
            end_timestamp_ms: 60_000.0,
            confidence: 0.9,
        };

        let result = split_segment_at_silence(&segment, 25 * 16000, || Ok(())).unwrap();
        assert!(result.len() >= 2);

        // Total samples should exceed input due to overlap
        let total_samples: usize = result.iter().map(|s| s.samples.len()).sum();
        assert!(total_samples >= 60 * 16000, "Overlap should not lose samples");
    }

    #[test]
    fn test_write_transcripts_json() {
        let dir = tempfile::tempdir().unwrap();
        let segments = vec![
            TranscriptSegment {
                id: "t-1".to_string(),
                text: "Hello world".to_string(),
                timestamp: "2024-01-01T00:00:00Z".to_string(),
                audio_start_time: Some(0.0),
                audio_end_time: Some(1.5),
                duration: Some(1.5),
                speaker: None,
                capture_source: None,
                speaker_edited: false,
                matched_person_id: None,
            },
            TranscriptSegment {
                id: "t-2".to_string(),
                text: "Second segment".to_string(),
                timestamp: "2024-01-01T00:00:01Z".to_string(),
                audio_start_time: Some(2.0),
                audio_end_time: Some(3.5),
                duration: Some(1.5),
                speaker: None,
                capture_source: None,
                speaker_edited: false,
                matched_person_id: None,
            },
        ];

        let result = write_transcripts_json(dir.path(), &segments);
        assert!(result.is_ok(), "write_transcripts_json failed: {:?}", result);

        // Verify file exists and is valid JSON
        let path = dir.path().join("transcripts.json");
        assert!(path.exists());

        let content = std::fs::read_to_string(&path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(parsed["total_segments"], 2);
        assert_eq!(parsed["version"], "1.0");
        assert_eq!(parsed["segments"][0]["text"], "Hello world");
        assert_eq!(parsed["segments"][1]["text"], "Second segment");
        assert_eq!(parsed["segments"][0]["sequence_id"], 0);
        assert_eq!(parsed["segments"][1]["sequence_id"], 1);

        // Verify temp file was cleaned up
        assert!(!dir.path().join(".transcripts.json.tmp").exists());
    }

    #[test]
    fn test_write_import_metadata() {
        let dir = tempfile::tempdir().unwrap();

        let result = write_import_metadata(
            dir.path(),
            "meeting-123",
            "Test Meeting",
            1800.0,
            "audio.mp4",
            "import",
            test_recording_start(),
        );
        assert!(result.is_ok(), "write_import_metadata failed: {:?}", result);

        let path = dir.path().join("metadata.json");
        assert!(path.exists());

        let content = std::fs::read_to_string(&path).unwrap();
        let parsed: serde_json::Value = serde_json::from_str(&content).unwrap();
        assert_eq!(parsed["version"], "1.0");
        assert_eq!(parsed["meeting_id"], "meeting-123");
        assert_eq!(parsed["meeting_name"], "Test Meeting");
        assert_eq!(parsed["duration_seconds"], 1800.0);
        assert_eq!(parsed["audio_file"], "audio.mp4");
        assert_eq!(parsed["status"], "completed");
        assert_eq!(parsed["source"], "import");
        assert_eq!(parsed["created_at"], "2026-08-30T12:00:00+00:00");
    }

    /// Integration test that decodes a real audio file and runs VAD.
    /// Run with: TEST_AUDIO_PATH=/path/to/audio.mp4 cargo test -- --ignored --nocapture
    #[test]
    #[ignore]
    fn test_import_pipeline_decode_vad() {
        let audio_path = std::env::var("TEST_AUDIO_PATH")
            .expect("Set TEST_AUDIO_PATH to run this integration test");

        let path = Path::new(&audio_path);
        assert!(path.exists(), "Audio file not found: {}", audio_path);

        // Step 1: Decode
        println!("Decoding {}...", audio_path);
        let decoded = crate::audio::decoder::decode_audio_file(path)
            .expect("Failed to decode audio file");
        println!(
            "Decoded: {:.2}s, {}Hz, {} channels, {} samples",
            decoded.duration_seconds,
            decoded.sample_rate,
            decoded.channels,
            decoded.samples.len()
        );

        // Step 2: Resample to 16kHz mono
        println!("Resampling to 16kHz mono...");
        let samples = decoded.to_whisper_format();
        println!("Resampled: {} samples ({:.2}s at 16kHz)", samples.len(), samples.len() as f64 / 16000.0);

        // Step 3: Run VAD with both redemption times and compare
        for redemption_ms in [400u32, 2000] {
            println!("\n--- VAD with redemption_time={}ms ---", redemption_ms);
            let segments = crate::audio::vad::get_speech_chunks_with_progress(
                &samples,
                redemption_ms,
                |progress, count| {
                    if progress % 20 == 0 {
                        println!("  VAD progress: {}% ({} segments)", progress, count);
                    }
                    true
                },
            ).expect("VAD failed");

            let total_segments = segments.len();
            println!("Found {} segments", total_segments);

            if !segments.is_empty() {
                let durations: Vec<f64> = segments.iter()
                    .map(|s| s.end_timestamp_ms - s.start_timestamp_ms)
                    .collect();
                let total_speech: f64 = durations.iter().sum();
                let avg = total_speech / durations.len() as f64;
                let min = durations.iter().cloned().fold(f64::INFINITY, f64::min);
                let max = durations.iter().cloned().fold(f64::NEG_INFINITY, f64::max);

                println!(
                    "Stats: avg={:.0}ms, min={:.0}ms, max={:.0}ms, total_speech={:.1}s/{:.1}s ({:.0}%)",
                    avg, min, max,
                    total_speech / 1000.0,
                    decoded.duration_seconds,
                    (total_speech / 1000.0 / decoded.duration_seconds) * 100.0
                );

                // Segments over 25s that would be split
                let oversized = durations.iter().filter(|d| **d > 25_000.0).count();
                println!("Segments >25s (would be split): {}", oversized);

                // Basic sanity checks
                assert!(total_speech > 0.0, "No speech detected");
                for (i, seg) in segments.iter().enumerate() {
                    assert!(!seg.samples.is_empty(), "Segment {} has no samples", i);
                    assert!(
                        seg.end_timestamp_ms > seg.start_timestamp_ms,
                        "Segment {} has invalid timestamps",
                        i
                    );
                }
            }
        }

        for (positive, negative) in [(0.42, 0.30), (0.30, 0.20), (0.20, 0.10), (0.10, 0.05)] {
            let segments = crate::audio::vad::get_speech_chunks_with_thresholds_and_progress(
                &samples,
                800,
                positive,
                negative,
                |_, _| true,
            )
            .expect("threshold sweep failed");
            let speech_seconds: f64 = segments
                .iter()
                .map(|segment| segment.end_timestamp_ms - segment.start_timestamp_ms)
                .sum::<f64>()
                / 1000.0;
            println!(
                "Thresholds {:.2}/{:.2}: {} segments, {:.1}s speech",
                positive,
                negative,
                segments.len(),
                speech_seconds
            );
            if positive == 0.20 {
                println!(
                    "Mic-calibrated ranges: {:?}",
                    segments
                        .iter()
                        .map(|segment| (
                            segment.start_timestamp_ms / 1000.0,
                            segment.end_timestamp_ms / 1000.0,
                        ))
                        .collect::<Vec<_>>()
                );
            }
        }
    }
}
